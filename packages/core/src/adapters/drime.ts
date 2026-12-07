import type { IRPage, IRDatabase, IRProperty, IRPropertyType, IRCell, IRBlock } from "../ir.ts";
import { pagePlainText, normTitle } from "../ir.ts";
import { uuid } from "../uuid.ts";
import type { SourceAdapter, TargetAdapter, WriteResult, PageRef } from "./types.ts";
import { pageToBlockNote, blockToBlockNote } from "../mapping/ir-to-blocknote.ts";
import { blockNoteDocToIR } from "../mapping/blocknote-to-ir.ts";

/**
 * Drime Pages adapter.
 *
 * Reverse-engineered + verified against the live API. Pages are served by an
 * internal notes service mounted under {base}/v1/notes. Auth is a personal
 * Bearer token (Settings -> Developers). Server-side calls use pure token auth
 * (no CSRF); browser-origin calls fall under Sanctum stateful/CSRF, so this is
 * meant to run server-side (Node), not in the page.
 *
 *   POST {base}/v1/notes                         {title, workspaceId}   -> create
 *   POST {base}/v1/notes/{id}?_method=PUT        {content, title, ...}  -> write
 *   GET  {base}/v1/notes/{id}                    -> note.content_json (string)
 *   GET  {base}/v1/notes                         -> list
 */

export type DrimeConfig = {
  token: string;
  base?: string;        // default https://app.drime.cloud/api/v1
  workspaceId?: number; // default 0 (personal)
  appOrigin?: string;   // for building share URLs; default https://app.drime.cloud
  /** Custom fetch (e.g. a session-cookie wrapper in an extension). */
  fetch?: typeof fetch;
  /** "bearer" (default) sends the token; "session" sends no Authorization
   *  header and expects `fetch` to carry cookies/CSRF itself. */
  auth?: "bearer" | "session";
  /** Base backoff for retries (ms); default 1000. Tests use 0. */
  retryBaseMs?: number;
};

export class DrimeClient {
  readonly base: string;
  readonly token: string;
  readonly workspaceId: number;
  readonly appOrigin: string;
  readonly auth: "bearer" | "session";
  private readonly fetchImpl: typeof fetch;
  private readonly retryBaseMs: number;
  private authHeaders(): Record<string, string> { return this.auth === "bearer" ? { Authorization: `Bearer ${this.token}` } : {}; }

  constructor(cfg: DrimeConfig) {
    this.auth = cfg.auth ?? "bearer";
    if (!cfg.token && this.auth === "bearer") throw new Error("DrimeClient: token is required (DRIME_API_TOKEN).");
    this.retryBaseMs = cfg.retryBaseMs ?? 1000;
    this.fetchImpl = cfg.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.base = (cfg.base ?? "https://app.drime.cloud/api/v1").replace(/\/$/, "");
    this.token = cfg.token;
    this.workspaceId = cfg.workspaceId ?? 0;
    this.appOrigin = cfg.appOrigin ?? "https://app.drime.cloud";
  }

  private get notesUrl() { return `${this.base}/v1/notes`; }

  private async req(method: string, url: string, body?: unknown): Promise<any> {
    // Retry transient rate/WAF blocks: 429, 503, and 403 served as an HTML
    // challenge page (Cloudflare) rather than a JSON auth error.
    const maxRetries = 5;
    const backoff = (attempt: number) => new Promise((r) => setTimeout(r, this.retryBaseMs ? Math.min(this.retryBaseMs * 2 ** attempt, 30000) + Math.random() * 500 : 0));
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            ...this.authHeaders(),
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e: any) {
        // Network-level failure (DNS, connection reset, timeout) before any
        // response: transient, so retry a few times before giving up.
        if (attempt < maxRetries) { await backoff(attempt); continue; }
        throw new Error(`Drime ${method} ${url} -> network error: ${e?.message ?? e}`);
      }
      const text = await res.text();
      let json: any = {};
      try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
      if (res.ok) return json;

      const isHtml = /^\s*<(?:!doctype|html)/i.test(text);
      // 429/503 are transient (retry hard). A 403 HTML challenge is usually a
      // content-based WAF rule that won't change on replay, so try only briefly.
      const rateLimited = res.status === 429 || res.status === 503;
      const wafBlock = res.status === 403 && isHtml;
      const limit = rateLimited ? maxRetries : (wafBlock ? 2 : 0);
      if ((rateLimited || wafBlock) && attempt < limit) {
        const retryAfter = Number(res.headers.get("retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter > 0) await new Promise((r) => setTimeout(r, retryAfter * 1000));
        else await backoff(attempt);
        continue;
      }
      const msg = json?.message || (isHtml ? `HTTP ${res.status} (WAF/HTML challenge)` : text.slice(0, 200)) || res.statusText;
      throw new Error(`Drime ${method} ${url} -> ${res.status}: ${msg}`);
    }
  }

  // Drime wraps a created/fetched entity under its own key, or sometimes `data`,
  // or returns it bare. Pull it out, trying each key in turn.
  private unwrap(j: any, ...keys: string[]): any {
    for (const k of keys) if (j && j[k] !== undefined) return j[k];
    return j;
  }

  async createNote(title: string, parentId?: string): Promise<any> {
    const body: Record<string, unknown> = { title, workspaceId: this.workspaceId };
    if (parentId) body.parent_id = parentId;
    const j = await this.req("POST", this.notesUrl, body);
    return this.unwrap(j, "note", "data");
  }

  async writeContent(id: string, content: unknown[], title: string, plain: string, meta?: { icon?: string; cover?: string }): Promise<void> {
    const body: Record<string, unknown> = {
      title,
      content,
      plain_text: plain,
      word_count: plain.split(/\s+/).filter(Boolean).length,
    };
    // Drime stores an icon as {emoji} or {url}, and a cover as {url} (verified
    // against the live editor). An emoji is a non-URL string; anything that
    // looks like a URL is an image, re-hosted into Drime first.
    if (meta?.icon) {
      if (/^https?:\/\//i.test(meta.icon)) {
        const u = await this.resolveImageUrl(meta.icon);
        if (u) body.icon = { url: u };
      } else {
        body.icon = { emoji: meta.icon };
      }
    }
    if (meta?.cover) {
      const u = await this.resolveImageUrl(meta.cover);
      if (u) body.cover = { url: u };
    }
    await this.req("POST", `${this.notesUrl}/${id}?_method=PUT`, body);
  }

  async getNote(id: string): Promise<any> {
    return this.unwrap(await this.req("GET", `${this.notesUrl}/${id}`), "note");
  }

  /** Move a note to Drime's trash (used by rollback). */
  async deleteNote(id: string): Promise<void> {
    await this.req("POST", `${this.notesUrl}/${id}?_method=DELETE`);
  }

  /** Prove the credentials work: GET /users/me is 401 unless authenticated
   *  (unlike GET notes, which answers 200 with an empty list). */
  async me(): Promise<any> {
    const r = await this.req("GET", `${this.base}/users/me`);
    return r?.user ?? r;
  }

  async listNotes(): Promise<any[]> {
    const arr = this.unwrap(await this.req("GET", this.notesUrl), "notes", "data");
    return Array.isArray(arr) ? arr : [];
  }

  pageUrl(id: string): string { return `${this.appOrigin}/dpages/${id}`; }

  // --- databases ---
  private dbUrl(id?: string) { return `${this.base}/v1/note-databases${id ? "/" + id : ""}`; }

  async createDatabase(noteId: string, title: string): Promise<any> {
    const j = await this.req("POST", this.dbUrl(), { note_id: noteId, title, workspaceId: this.workspaceId });
    return this.unwrap(j, "database", "data");
  }

  /** Returns { id, fields:[...], views:[...] } for a database. */
  async getDatabase(id: string): Promise<any> {
    const j = await this.req("GET", this.dbUrl(id));
    const db = j.database ?? j;
    return { id: db.id ?? id, fields: j.fields ?? db.fields ?? [], views: j.views ?? db.views ?? [] };
  }

  async createView(dbId: string, type: string, name: string): Promise<any> {
    return this.unwrap(await this.req("POST", `${this.dbUrl(dbId)}/views`, { type, name }), "view", "data");
  }

  async updateView(dbId: string, viewId: string, patch: Record<string, unknown>): Promise<any> {
    return this.unwrap(await this.req("POST", `${this.dbUrl(dbId)}/views/${viewId}?_method=PUT`, patch), "view", "data");
  }

  /** Download an image from a URL and upload it to Drime storage. Returns a
   *  Drime file URL (renders in the authenticated app), or null on failure.
   *  Used to re-host Notion's expiring signed S3 cover images. */
  async uploadImageFromUrl(url: string): Promise<string | null> {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const ct = res.headers.get("content-type") || "";
      // Only re-host real images. An expired/invalid source often returns an
      // HTML error page with status 200; uploading that would create a broken
      // file. Verify the content type (and sniff the bytes as a backstop).
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0) return null;
      const looksImage = /^image\//i.test(ct) || buf[0] === 0xFF /*jpg*/ || buf[0] === 0x89 /*png*/ || buf[0] === 0x47 /*gif*/ || (buf[0] === 0x52 && buf[8] === 0x57) /*webp*/;
      if (!looksImage) return null;
      const ext = (ct.match(/png|webp|gif/) ?? ["jpg"])[0];
      const fd = new FormData();
      fd.append("file", new Blob([buf], { type: ct }), `cover.${ext}`);
      if (this.workspaceId) fd.append("workspaceId", String(this.workspaceId));
      const up = await this.fetchImpl(`${this.base}/uploads`, {
        method: "POST",
        headers: { ...this.authHeaders(), Accept: "application/json" },
        body: fd,
      });
      if (!up.ok) return null;
      const fe = this.unwrap(await up.json(), "fileEntry", "data");
      return fe?.id ? `${this.appOrigin}/api/v1/file-entries/${fe.id}` : null;
    } catch { return null; }
  }

  /** Resolve an image URL for storage in Drime. Notion's expiring signed S3
   *  URLs (and image-proxy URLs that wrap them) are re-hosted into Drime so the
   *  link stays valid; stable external URLs (Unsplash, notion.so static) are
   *  used as-is. Optional cache de-dupes repeats within one database/page. */
  async resolveImageUrl(raw: string, cache?: Map<string, string>): Promise<string | undefined> {
    if (cache?.has(raw)) return cache.get(raw);
    const needsReupload = /amazonaws\.com|X-Amz-|\/image\//i.test(raw);
    const out = needsReupload ? (await this.uploadImageFromUrl(raw)) ?? undefined : raw;
    if (out && cache) cache.set(raw, out);
    return out;
  }

  async createField(dbId: string, field: { name: string; type: string; config?: unknown }): Promise<any> {
    const j = await this.req("POST", `${this.dbUrl(dbId)}/fields`, { name: field.name, type: field.type, config: field.config ?? {} });
    return this.unwrap(j, "field", "data");
  }

  async createRow(dbId: string, values: Record<string, unknown>): Promise<any> {
    return this.unwrap(await this.req("POST", `${this.dbUrl(dbId)}/rows`, { values }), "row", "data");
  }

  /** Update one row's values. Drime MERGES the given `values` into the row
   *  (unsent fields are preserved), so this is safe for a partial patch such as
   *  setting only "__row_note". Verified against the live editor's save call. */
  async updateRow(dbId: string, rowId: string, values: Record<string, unknown>): Promise<any> {
    const q = this.workspaceId ? `?workspaceId=${this.workspaceId}&_method=PUT` : `?_method=PUT`;
    return this.unwrap(await this.req("POST", `${this.dbUrl(dbId)}/rows/${rowId}${q}`, { values }), "row", "data");
  }

  async listRows(dbId: string, viewId?: string): Promise<any[]> {
    const arr = this.unwrap(await this.req("GET", `${this.dbUrl(dbId)}/rows${viewId ? "?view_id=" + viewId : ""}`), "rows", "data");
    return Array.isArray(arr) ? arr : [];
  }
}

// --- IR -> Drime database mapping helpers ---

export function slug(s: string): string {
  return (s || "opt").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "opt";
}

// Drime field type for each IR property type. Relation/rollup/person are
// imported as text (Notion gives names/ids, not Drime user/row refs) so nothing
// is lost and nothing breaks.
const FIELD_TYPE: Record<IRPropertyType, string> = {
  text: "text", number: "number", select: "select", multi_select: "multi_select",
  date: "date", checkbox: "checkbox", url: "url", email: "email", phone: "phone",
  files: "files", person: "text", relation: "text", rollup: "text",
};

function fieldConfig(p: IRProperty): unknown {
  if ((p.type === "select" || p.type === "multi_select") && p.options) {
    return { options: p.options.map((o) => ({ id: slug(o.name), name: o.name, color: o.color ?? "default" })) };
  }
  return {};
}

/** Re-host image urls inside a BlockNote doc (row-note bodies), in place. */
export async function rehostBlockNoteImages(blocks: any[], resolve: (u: string) => Promise<string | undefined>): Promise<void> {
  for (const b of blocks ?? []) {
    if (b?.type === "image" && typeof b?.props?.url === "string" && b.props.url) {
      const u = await resolve(b.props.url); if (u) b.props.url = u;
    }
    if (Array.isArray(b?.children)) await rehostBlockNoteImages(b.children, resolve);
  }
}

/** Backfill one existing row's page body (the row-note) from IR blocks.
 *  Converts to a BlockNote doc, re-hosts its images into Drime, and PUTs it as
 *  the "__row_note" value (a merge, so the row's column values are preserved).
 *  Used to add bodies to a database that was migrated before bodies were
 *  carried, without recreating the rows. Pass a no-op `resolveUrl` to keep
 *  external image urls as-is. */
export async function writeRowBody(
  client: DrimeClient,
  dbId: string,
  rowId: string,
  body: IRBlock[],
  resolveUrl: (u: string) => Promise<string | undefined> = async (u) => u,
): Promise<void> {
  const doc = body.map(blockToBlockNote);
  await rehostBlockNoteImages(doc, resolveUrl);
  await client.updateRow(dbId, rowId, { __row_note: JSON.stringify(doc) });
}

export type BackfillItem = {
  title: string;
  rowId?: string;          // matched Drime row
  blocks: number;          // body blocks available from the source
  action: "write" | "skip-has-body" | "skip-no-body" | "no-match" | "written" | "failed";
  error?: string;
};

/** Add page bodies to an EXISTING Drime database from a source IRDatabase
 *  (rows matched by normalized title; duplicate titles pair up in order).
 *  Rows that already have a body are left alone unless `force`. With `dryRun`
 *  nothing is written; the returned plan says what would happen. */
export async function backfillRowBodies(
  client: DrimeClient,
  dbId: string,
  src: IRDatabase,
  opts: { force?: boolean; dryRun?: boolean; resolveUrl?: (u: string) => Promise<string | undefined>; log?: (s: string) => void } = {},
): Promise<BackfillItem[]> {
  const db = await client.getDatabase(dbId);
  const primary = (db.fields ?? []).find((f: any) => f.is_primary) ?? (db.fields ?? [])[0];
  if (!primary) throw new Error(`Drime database ${dbId} has no fields`);
  const rows = await client.listRows(dbId);
  const pool = new Map<string, any[]>();
  for (const r of rows) {
    const k = normTitle(String(r.values?.[primary.id] ?? ""));
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k)!.push(r);
  }
  const out: BackfillItem[] = [];
  for (const row of src.rows) {
    const blocks = row.body?.length ?? 0;
    const cand = pool.get(normTitle(row.title))?.shift();
    if (!cand) { out.push({ title: row.title, blocks, action: "no-match" }); continue; }
    if (!blocks) { out.push({ title: row.title, rowId: cand.id, blocks, action: "skip-no-body" }); continue; }
    const has = typeof cand.values?.__row_note === "string" && cand.values.__row_note.length > 2;
    if (has && !opts.force) { out.push({ title: row.title, rowId: cand.id, blocks, action: "skip-has-body" }); continue; }
    if (opts.dryRun) { out.push({ title: row.title, rowId: cand.id, blocks, action: "write" }); continue; }
    try {
      await writeRowBody(client, dbId, cand.id, row.body!, opts.resolveUrl ?? ((u) => client.resolveImageUrl(u)));
      out.push({ title: row.title, rowId: cand.id, blocks, action: "written" });
      opts.log?.(`  ✓ ${row.title} (${blocks} blocks)`);
    } catch (e: any) {
      out.push({ title: row.title, rowId: cand.id, blocks, action: "failed", error: String(e?.message ?? e) });
      opts.log?.(`  ✗ ${row.title}: ${e?.message ?? e}`);
    }
  }
  return out;
}

/** Pull a Drime database id out of a dpages db URL or accept a bare uuid. */
export function drimeDbIdFrom(s: string): string {
  const m = /\/db\/([0-9a-f-]{36})/i.exec(s) ?? /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  if (!m) throw new Error(`not a Drime database id or URL: ${s}`);
  return m[1];
}

function coerceCell(p: IRProperty, v: IRCell): unknown {
  if (v === null || v === undefined) return null;
  switch (p.type) {
    case "select": return slug(String(v));
    case "multi_select": return (Array.isArray(v) ? v : [v]).map((x) => slug(String(x)));
    case "checkbox": return !!v;
    case "number": return typeof v === "number" ? v : Number(v) || null;
    case "files": return null; // handled in buildDatabaseOnNote (async re-host)
    default: return Array.isArray(v) ? v.join(", ") : String(v);
  }
}

/**
 * Build a Drime database ON an existing note from an IR database: create the
 * database, add a field per non-title property, then insert the rows. Returns
 * the database id and its default view id (for embedding an inlineDatabase
 * block). Shared by the single-DB target and the recursive migrator.
 */
export async function buildDatabaseOnNote(client: DrimeClient, noteId: string, db: IRDatabase): Promise<{ dbId: string; viewId: string; rowIds: (string | undefined)[]; fieldIds: Record<string, string> }> {
  const rowIds: (string | undefined)[] = [];
  const title = db.title || "Imported database";
  const created = await client.createDatabase(noteId, title);
  const dbId: string = created.id;

  // auto schema: primary (title) field + default view (grid)
  let schema = await client.getDatabase(dbId);
  const primary = schema.fields.find((f: any) => f.is_primary) ?? schema.fields[0];
  let defaultViewId = (schema.views[0] ?? {}).id;

  // If the source rendered a non-grid view (gallery/board/list/calendar),
  // create that view type and embed it instead of the default grid.
  let nonGridViewId: string | undefined;
  const viewType = db.viewType && db.viewType !== "grid" ? db.viewType : undefined;
  if (viewType) {
    try {
      const v = await client.createView(dbId, viewType, viewType.charAt(0).toUpperCase() + viewType.slice(1));
      if (v?.id) { defaultViewId = v.id; nonGridViewId = v.id; }
    } catch { /* fall back to grid */ }
  }

  // a field per non-title IR property
  const titleProp = db.properties.find((p) => p.isTitle);
  for (const p of db.properties) {
    if (p === titleProp) continue;
    await client.createField(dbId, { name: p.name, type: FIELD_TYPE[p.type], config: fieldConfig(p) });
  }
  // a "Cover" url field for card cover images (galleries)
  const hasCovers = db.rows.some((r) => r.cover);
  if (hasCovers) {
    try { await client.createField(dbId, { name: "Cover", type: "url", config: {} }); } catch { /* ignore */ }
  }

  // re-read schema to map property name -> field id
  schema = await client.getDatabase(dbId);
  const fieldByName = new Map<string, any>();
  for (const f of schema.fields) if (!fieldByName.has(f.name)) fieldByName.set(f.name, f);
  const propByName = new Map(db.properties.map((p) => [p.name, p] as const));
  const coverFieldId: string | undefined = fieldByName.get("Cover")?.id;

  // Notion signed S3 covers/files expire; re-host those into Drime. Stable
  // external URLs (unsplash, notion.so static) are used directly. One cache
  // across covers and file cells de-dupes repeats.
  const urlCache = new Map<string, string>();
  const resolveUrl = (raw: string) => client.resolveImageUrl(raw, urlCache);
  const fileProps = db.properties.filter((p) => p.type === "files");

  // rows
  for (const row of db.rows) {
    const values: Record<string, unknown> = {};
    if (primary) values[primary.id] = row.title;
    for (const [name, raw] of Object.entries(row.cells)) {
      const f = fieldByName.get(name);
      const p = propByName.get(name);
      if (!f || !p || p.type === "files") continue; // files handled below (async re-host)
      const val = coerceCell(p, raw);
      if (val !== null) values[f.id] = val;
    }
    // files columns: re-host each URL, store as [{url}] (Drime files-field shape)
    for (const p of fileProps) {
      const f = fieldByName.get(p.name);
      if (!f) continue;
      const raw = row.cells[p.name];
      const urls = Array.isArray(raw) ? raw.map(String) : (raw ? [String(raw)] : []);
      const out: { url: string }[] = [];
      for (const u of urls) { const r = await resolveUrl(u); if (r) out.push({ url: r }); }
      if (out.length) values[f.id] = out;
    }
    if (coverFieldId && row.cover) {
      const url = await resolveUrl(row.cover);
      if (url) values[coverFieldId] = url;
    }
    // Row page body -> Drime row-note. Stored as a stringified BlockNote doc in
    // the special "__row_note" value (same shape as a page's content_json), so
    // the body renders when the row is opened.
    if (row.body?.length) {
      const doc = row.body.map(blockToBlockNote);
      await rehostBlockNoteImages(doc, resolveUrl);
      values["__row_note"] = JSON.stringify(doc);
    }
    const made = await client.createRow(dbId, values);
    rowIds.push(made?.id);
  }

  // Wire the non-grid view to the field that drives it: gallery -> cover,
  // board -> first select/status column, calendar -> first date column.
  if (nonGridViewId && viewType) {
    const label = viewType.charAt(0).toUpperCase() + viewType.slice(1);
    let config: Record<string, unknown> | undefined;
    if (viewType === "gallery" && coverFieldId) {
      config = { gallery_cover_field: coverFieldId };
    } else if (viewType === "board") {
      const groupProp = db.properties.find((p) => p.type === "select" || p.type === "multi_select");
      const gf = groupProp && fieldByName.get(groupProp.name);
      if (gf) config = { board_group_field: gf.id };
    } else if (viewType === "calendar") {
      const dateProp = db.properties.find((p) => p.type === "date");
      const df = dateProp && fieldByName.get(dateProp.name);
      if (df) config = { calendar_date_field: df.id };
    }
    if (config) {
      try { await client.updateView(dbId, nonGridViewId, { name: label, type: viewType, config }); } catch { /* ignore */ }
    }
  }
  const fieldIds: Record<string, string> = {};
  for (const [name, f] of fieldByName) fieldIds[name] = (f as any).id;
  return { dbId, viewId: defaultViewId, rowIds, fieldIds };
}

export function inlineDatabaseBlock(dbId: string, viewId: string): Record<string, unknown> {
  return {
    id: uuid(),
    type: "inlineDatabase",
    props: { databaseId: dbId, defaultViewId: viewId, linked: false, kind: "" },
    content: [],
    children: [],
  };
}

export class DrimeTarget implements TargetAdapter {
  readonly name = "drime";
  private client: DrimeClient;
  constructor(client: DrimeClient) { this.client = client; }

  async writePage(page: IRPage): Promise<WriteResult> {
    const note = await this.client.createNote(page.title || "Untitled");
    const id: string = note.id;
    const content = pageToBlockNote(page);
    await this.client.writeContent(id, content, page.title || "Untitled", pagePlainText(page));
    return { id, url: this.client.pageUrl(id), title: page.title || "Untitled" };
  }

  async writeDatabase(db: IRDatabase): Promise<WriteResult> {
    const title = db.title || "Imported database";
    const note = await this.client.createNote(title);
    const { dbId, viewId } = await buildDatabaseOnNote(this.client, note.id, db);
    await this.client.writeContent(note.id, [inlineDatabaseBlock(dbId, viewId)], title, `${title} (${db.rows.length} rows)`);
    return { id: note.id, url: this.client.pageUrl(note.id), title };
  }
}

export class DrimeSource implements SourceAdapter {
  readonly name = "drime";
  private client: DrimeClient;
  constructor(client: DrimeClient) { this.client = client; }

  async listPages(): Promise<PageRef[]> {
    const notes = await this.client.listNotes();
    return notes.map((n) => ({ id: n.id, title: n.title ?? "Untitled", url: this.client.pageUrl(n.id) }));
  }

  async getPage(id: string): Promise<IRPage> {
    const n = await this.client.getNote(id);
    let doc: any[] = [];
    try { doc = JSON.parse(n.content_json ?? "[]"); } catch { doc = []; }
    const iconStr = (n.icon && typeof n.icon === "object") ? (n.icon.emoji ?? n.icon.url) : n.icon;
    return {
      title: n.title ?? "Untitled",
      icon: iconStr ?? undefined,
      blocks: blockNoteDocToIR(doc),
      sourceId: id,
      sourceUrl: this.client.pageUrl(id),
    };
  }
}
