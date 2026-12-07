import type { IRPage, IRDatabase, IRProperty, IRPropertyType, IRCell, IRBlock, IRRow, IRView, IRFilterOperator, IRDatabaseViewType } from "../ir.ts";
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

export type UploadedFile = { url: string; entryId: string | number; name: string; mime: string; size: number };

/** Signed / proxied urls that stop working: re-host these. */
export function isExpiringUrl(raw: string): boolean {
  return /amazonaws\.com|X-Amz-|\/image\/|file\.notion\.so|prod-files-secure|secure\.notion-static\.com/i.test(raw);
}

function fileNameFromUrl(url: string): string {
  try {
    const p = new URL(url).pathname.split("/").filter(Boolean).pop();
    return p ? decodeURIComponent(p) : "file";
  } catch { return "file"; }
}

/** Read a response body, giving up (null) past `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) { const b = new Uint8Array(await res.arrayBuffer()); return b.byteLength > max ? null : b; }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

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

  /** Returns { id, title, note_id, fields:[...], views:[...] } for a database. */
  async getDatabase(id: string): Promise<any> {
    const j = await this.req("GET", this.dbUrl(id));
    const db = j.database ?? j;
    return {
      id: db.id ?? id, fields: j.fields ?? db.fields ?? [], views: j.views ?? db.views ?? [],
      ...(db.title !== undefined ? { title: db.title } : {}), ...(db.note_id ? { note_id: db.note_id } : {}),
      ...(db.icon ? { icon: db.icon } : {}),
    };
  }

  /** Change a field (name / type / config). Drime keeps the field id, so a
   *  text column can be turned into a relation once its target exists. */
  async updateField(dbId: string, fieldId: string, patch: { name?: string; type?: string; config?: unknown }): Promise<any> {
    return this.unwrap(await this.req("POST", `${this.dbUrl(dbId)}/fields/${fieldId}?_method=PUT`, patch), "field", "data");
  }

  /** People who can be assigned on a note: [{id, name, email}]. Drime has no
   *  workspace-members listing on this API; this is the note-scoped list the
   *  editor uses for task assignees. */
  async listMembers(noteId: string): Promise<{ id: number | string; name: string; email?: string }[]> {
    const j = await this.req("GET", `${this.notesUrl}/${noteId}/task-members`);
    const arr = this.unwrap(j, "members", "data");
    return Array.isArray(arr) ? arr : [];
  }

  /** Move uploaded file entries to Drime's trash (recoverable). */
  async deleteFileEntries(ids: (string | number)[]): Promise<void> {
    if (!ids.length) return;
    await this.req("POST", `${this.base}/file-entries/delete`, { entryIds: ids, deleteForever: false });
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

  /** Download any file (pdf, video, audio, archive...) from a URL and upload
   *  it to Drime storage. Refuses HTML pages (an expired link often answers
   *  200 with an error page) and anything over `maxBytes` (default 50 MB,
   *  checked against Content-Length and while reading). Returns the Drime file
   *  URL plus the created entry, or null on any failure. */
  async uploadFileFromUrl(url: string, opts: { maxBytes?: number; name?: string } = {}): Promise<UploadedFile | null> {
    const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const ct = (res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
      if (/^text\/html/i.test(ct)) return null;
      const len = Number(res.headers.get("content-length"));
      if (Number.isFinite(len) && len > maxBytes) { await res.body?.cancel().catch(() => {}); return null; }
      const buf = await readCapped(res, maxBytes);
      if (!buf || buf.byteLength === 0) return null;
      // Sniff an HTML body served with a generic type.
      const head = new TextDecoder().decode(buf.slice(0, 64)).trimStart().toLowerCase();
      if (head.startsWith("<!doctype html") || head.startsWith("<html")) return null;
      const name = (opts.name || fileNameFromUrl(url)).slice(0, 200);
      const fd = new FormData();
      fd.append("file", new Blob([buf as BlobPart], { type: ct }), name);
      if (this.workspaceId) fd.append("workspaceId", String(this.workspaceId));
      const up = await this.fetchImpl(`${this.base}/uploads`, {
        method: "POST",
        headers: { ...this.authHeaders(), Accept: "application/json" },
        body: fd,
      });
      if (!up.ok) return null;
      const fe = this.unwrap(await up.json(), "fileEntry", "data");
      if (!fe?.id) return null;
      return { url: `${this.appOrigin}/api/v1/file-entries/${fe.id}`, entryId: fe.id, name: fe.name ?? name, mime: fe.mime ?? ct, size: fe.file_size ?? buf.byteLength };
    } catch { return null; }
  }

  /** Resolve an attachment URL for storage in Drime. Expiring source urls
   *  (signed S3, Notion file proxies) are always re-hosted; with `force` any
   *  http(s) file is copied into Drime. Falls back to the original url when the
   *  copy fails (size cap, HTML, network), so nothing is dropped. */
  async resolveFileUrl(raw: string, cache?: Map<string, string>, opts: { force?: boolean; maxBytes?: number; onUpload?: (f: UploadedFile) => void } = {}): Promise<string> {
    if (cache?.has(raw)) return cache.get(raw)!;
    let out = raw;
    if (/^https?:\/\//i.test(raw) && !raw.startsWith(`${this.appOrigin}/api/v1/file-entries/`) && (opts.force || isExpiringUrl(raw))) {
      const up = await this.uploadFileFromUrl(raw, { maxBytes: opts.maxBytes });
      if (up) { out = up.url; opts.onUpload?.(up); }
    }
    cache?.set(raw, out);
    return out;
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

// Drime field type for each IR property type. Drime has native person tags
// (free-form {id,name}), files and relation fields. A relation is created as
// text (readable titles) and converted to a real Drime relation by
// `linkDrimeRelations` once its target database exists; rollups / formulas
// are stored as their computed snapshot (Drime field types cannot be given
// values for computed columns, and Drime fields have no description).
const FIELD_TYPE: Record<IRPropertyType, string> = {
  text: "text", number: "number", select: "select", multi_select: "multi_select",
  date: "date", checkbox: "checkbox", url: "url", email: "email", phone: "phone",
  files: "files", person: "person", relation: "text", rollup: "text",
};

function fieldConfig(p: IRProperty): unknown {
  if ((p.type === "select" || p.type === "multi_select") && p.options) {
    // Option order is kept (status options arrive ordered group by group).
    const seen = new Set<string>();
    const options = [];
    for (const o of p.options) {
      const id = slug(o.name);
      if (seen.has(id)) continue;
      seen.add(id);
      options.push({ id, name: o.name, color: drimeColor(o.color) });
    }
    return { options };
  }
  return {};
}

// Notion's option palette maps onto Drime's tag colors by name.
function drimeColor(c: string | undefined): string {
  return (c || "default").replace(/_background$/, "");
}

/** Stable Drime person-tag id for a name (Drime person fields hold
 *  free-form {id, name} tags, not workspace user ids). */
export function personTagId(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return `p_${(h >>> 0).toString(36).padStart(7, "0").slice(0, 8)}`;
}

/** Person cell -> Drime person tags. Members (from Drime) matched by email
 *  give the canonical Drime display name. */
function personTags(row: IRRow, p: IRProperty, raw: IRCell, members?: Map<string, string>): { id: string; name: string }[] | null {
  const people = row.people?.[p.name];
  const names: string[] = people?.length
    ? people.map((u) => (u.email && members?.get(u.email.toLowerCase())) || u.name).filter(Boolean)
    : (Array.isArray(raw) ? raw.map(String) : raw == null || raw === "" ? [] : String(raw).split(/,\s*/)).filter(Boolean);
  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const n of names) { if (seen.has(n)) continue; seen.add(n); out.push({ id: personTagId(n), name: n }); }
  return out.length ? out : null;
}

/** BlockNote attachment block types re-hosted like images. */
const FILE_BLOCKS = new Set(["file", "video", "audio"]);

/** Re-host image urls (and, with `resolveFile`, attachment urls) inside a
 *  BlockNote doc (row-note bodies), in place. */
export async function rehostBlockNoteImages(
  blocks: any[],
  resolve: (u: string) => Promise<string | undefined>,
  resolveFile?: (u: string) => Promise<string | undefined>,
): Promise<void> {
  for (const b of blocks ?? []) {
    if (b?.type === "image" && typeof b?.props?.url === "string" && b.props.url) {
      const u = await resolve(b.props.url); if (u) b.props.url = u;
    }
    if (resolveFile && FILE_BLOCKS.has(b?.type) && typeof b?.props?.url === "string" && b.props.url) {
      const u = await resolveFile(b.props.url); if (u) b.props.url = u;
    }
    if (Array.isArray(b?.children)) await rehostBlockNoteImages(b.children, resolve, resolveFile);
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
    case "person": return null; // handled in buildDatabaseOnNote (person tags)
    default: return Array.isArray(v) ? v.join(", ") : String(v);
  }
}

export type BuiltDatabase = { dbId: string; viewId: string; rowIds: (string | undefined)[]; fieldIds: Record<string, string>; viewIds?: string[] };

export type BuildDatabaseOptions = {
  /** Copy every attachment (files cells, file/video/audio blocks in row
   *  bodies) into Drime, not just expiring urls. Default false. */
  rehostAllFiles?: boolean;
  /** Called for every file uploaded to Drime (cleanup / accounting). */
  onUpload?: (f: UploadedFile) => void;
};

/**
 * Build a Drime database ON an existing note from an IR database: create the
 * database, add a field per non-title property, then insert the rows, then
 * recreate the source views (filters, sorts, grouping, hidden columns).
 * Returns the database id and its default view id (for embedding an
 * inlineDatabase block). Shared by the single-DB target and the recursive
 * migrator.
 */
export async function buildDatabaseOnNote(client: DrimeClient, noteId: string, db: IRDatabase, opts: BuildDatabaseOptions = {}): Promise<BuiltDatabase> {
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
  // (When the source supplied its full view list, `applyViews` below builds
  // every view instead.)
  let nonGridViewId: string | undefined;
  const viewType = !db.views?.length && db.viewType && db.viewType !== "grid" ? db.viewType : undefined;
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
  // Attachments (files cells, file/video/audio body blocks) use the generic
  // uploader: images-only re-hosting used to drop PDFs and other files.
  const fileCache = new Map<string, string>();
  const resolveFile = (raw: string, force = false) => client.resolveFileUrl(raw, fileCache, { force: force || !!opts.rehostAllFiles, onUpload: opts.onUpload });
  const fileProps = db.properties.filter((p) => p.type === "files");
  const personProps = db.properties.filter((p) => p.type === "person" && !p.isTitle);

  // Person columns: match people by email to Drime members (canonical names)
  // when the source exposed emails; Drime person fields are name tags.
  let members: Map<string, string> | undefined;
  if (personProps.length && db.rows.some((r) => Object.values(r.people ?? {}).some((l) => l.some((u) => u.email)))) {
    try {
      members = new Map();
      for (const m of await client.listMembers(noteId)) if (m.email) members.set(String(m.email).toLowerCase(), m.name);
    } catch { members = undefined; }
  }

  // rows
  for (const row of db.rows) {
    const values: Record<string, unknown> = {};
    if (primary) values[primary.id] = row.title;
    for (const [name, raw] of Object.entries(row.cells)) {
      const f = fieldByName.get(name);
      const p = propByName.get(name);
      if (!f || !p || p.type === "files" || p.type === "person") continue; // async / structured below
      const val = coerceCell(p, raw);
      if (val !== null) values[f.id] = val;
    }
    for (const p of personProps) {
      const f = fieldByName.get(p.name);
      const tags = f ? personTags(row, p, row.cells[p.name] ?? null, members) : null;
      if (f && tags) values[f.id] = tags;
    }
    // files columns: re-host each URL, store as [{url, name}] (Drime files-field shape)
    for (const p of fileProps) {
      const f = fieldByName.get(p.name);
      if (!f) continue;
      const raw = row.cells[p.name];
      const urls = Array.isArray(raw) ? raw.map(String) : (raw ? [String(raw)] : []);
      const out: { url: string; name?: string }[] = [];
      for (const u of urls) { const r = await resolveFile(u); if (r) out.push({ url: r, name: fileNameFromUrl(u) }); }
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
      await rehostBlockNoteImages(doc, resolveUrl, (u) => resolveFile(u, true));
      values["__row_note"] = JSON.stringify(doc);
    }
    const made = await client.createRow(dbId, values);
    rowIds.push(made?.id);
  }

  let viewIds: string[] | undefined;
  if (db.views?.length) {
    viewIds = await applyViews(client, dbId, db, schema.views[0]?.id, fieldByName, coverFieldId);
    if (viewIds[0]) defaultViewId = viewIds[0];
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
  return { dbId, viewId: defaultViewId, rowIds, fieldIds, ...(viewIds ? { viewIds } : {}) };
}

/** IR view -> Drime view config (field ids instead of names; select values
 *  as option ids). Unknown properties are skipped, never guessed. */
export function drimeViewConfig(view: IRView, db: IRDatabase, fieldId: (name: string) => string | undefined, coverFieldId?: string): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const propByName = new Map(db.properties.map((p) => [p.name, p] as const));
  const filters = (view.filters ?? []).flatMap((f) => {
    const id = fieldId(f.property);
    if (!id) return [];
    const p = propByName.get(f.property);
    let value: unknown = f.value ?? "";
    if (p && (p.type === "select" || p.type === "multi_select") && value !== "") {
      value = (Array.isArray(value) ? value : [value]).map((x) => slug(String(x)));
    }
    if (p?.type === "date" && typeof value === "string" && value) value = { mode: "exact", date: value };
    return [{ field_id: id, operator: f.operator, value }];
  });
  if (filters.length) { config.filters = filters; config.filter_match = view.filterMatch ?? "and"; }
  const sorts = (view.sorts ?? []).flatMap((s) => { const id = fieldId(s.property); return id ? [{ field_id: id, direction: s.direction }] : []; });
  if (sorts.length) config.sorts = sorts;
  const groupId = view.groupBy ? fieldId(view.groupBy) : undefined;
  if (groupId) { config.group = { field_id: groupId }; if (view.type === "board") config.board_group_field = groupId; }
  if (view.type === "board" && !groupId) {
    const gp = db.properties.find((p) => p.type === "select" || p.type === "multi_select");
    const gid = gp && fieldId(gp.name);
    if (gid) config.board_group_field = gid;
  }
  if (view.type === "gallery" && coverFieldId) config.gallery_cover_field = coverFieldId;
  if (view.type === "calendar") {
    const dp = db.properties.find((p) => p.type === "date");
    const did = dp && fieldId(dp.name);
    if (did) config.calendar_date_field = did;
  }
  const order = (view.order ?? []).map(fieldId).filter((x): x is string => !!x);
  if (order.length) config.column_order = order;
  if (view.hidden?.length) {
    const hidden = new Set(view.hidden.map(fieldId).filter(Boolean));
    const titleId = fieldId(db.properties.find((p) => p.isTitle)?.name ?? "");
    const all = [...new Set([...(order.length ? order : []), ...db.properties.map((p) => fieldId(p.name)).filter((x): x is string => !!x)])];
    const visible = all.filter((id) => !hidden.has(id) || id === titleId);
    if (visible.length && visible.length < all.length) config.visible_fields = visible;
  }
  return config;
}

/** Recreate the source views on a Drime database. The first view reuses the
 *  default grid when it is a grid, else a new view is created; returns the
 *  view ids in source order (first = the one to embed). */
async function applyViews(client: DrimeClient, dbId: string, db: IRDatabase, defaultGridId: string | undefined, fieldByName: Map<string, any>, coverFieldId?: string): Promise<string[]> {
  const ids: string[] = [];
  const fieldId = (name: string) => {
    const p = db.properties.find((x) => x.name === name);
    return p?.isTitle ? (fieldByName.get(name)?.id ?? primaryIdOf(fieldByName)) : fieldByName.get(name)?.id;
  };
  for (let i = 0; i < (db.views ?? []).length; i++) {
    const v = db.views![i];
    const type = v.type || "grid";
    const name = (v.name || type.charAt(0).toUpperCase() + type.slice(1)).slice(0, 100);
    const config = drimeViewConfig(v, db, fieldId, coverFieldId);
    try {
      let id: string | undefined;
      if (i === 0 && type === "grid" && defaultGridId) id = defaultGridId;
      else id = (await client.createView(dbId, type, name))?.id;
      if (!id) continue;
      await client.updateView(dbId, id, { name, type, config });
      ids.push(id);
    } catch { /* a view Drime rejects is skipped; data is unaffected */ }
  }
  return ids;
}

function primaryIdOf(fieldByName: Map<string, any>): string | undefined {
  for (const f of fieldByName.values()) if (f?.is_primary) return f.id;
  return undefined;
}

/** A Drime database built from IR, for the end-of-run relations pass. */
export type RelationJob = { db: IRDatabase; created: BuiltDatabase };

/**
 * Turn relation columns into real Drime relation fields once every database
 * of a run exists. For each relation property whose target database is known
 * (`dbTarget(sourceDbId)`), the text column is converted in place
 * (PUT field type=relation, config.database_id) and every row's value is set
 * to the related target row ids (`rowTarget(sourceRowId)`). Relations whose
 * target database was not migrated stay as readable text. Returns how many
 * columns were linked.
 */
export async function linkDrimeRelations(
  client: DrimeClient,
  jobs: RelationJob[],
  dbTarget: (sourceDbId: string) => string | undefined,
  rowTarget: (sourceRowId: string) => string | undefined,
  log?: (line: string) => void,
): Promise<number> {
  let linked = 0;
  for (const { db, created } of jobs) {
    for (const p of db.properties) {
      if (p.type !== "relation" || !p.relationDbSourceId) continue;
      const fieldId = created.fieldIds[p.name];
      const target = dbTarget(p.relationDbSourceId);
      if (!fieldId || !target) { log?.(`relation "${p.name}" kept as text (target database not migrated)`); continue; }
      try {
        await client.updateField(created.dbId, fieldId, { type: "relation", config: { database_id: target } });
      } catch (e: any) { log?.(`relation "${p.name}": field not converted: ${e?.message ?? e}`); continue; }
      for (let i = 0; i < db.rows.length; i++) {
        const rid = created.rowIds[i];
        if (!rid) continue;
        const ids = (db.rows[i].relations?.[p.name] ?? []).map(rowTarget).filter((x): x is string => !!x);
        try { await client.updateRow(created.dbId, rid, { [fieldId]: ids }); }
        catch (e: any) { log?.(`relation "${p.name}" row ${db.rows[i].title}: ${e?.message ?? e}`); }
      }
      linked++;
    }
  }
  return linked;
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

// --- Drime database -> IR ---------------------------------------------------

const DRIME_TO_IR: Record<string, IRPropertyType> = {
  text: "text", number: "number", select: "select", multi_select: "multi_select", date: "date",
  checkbox: "checkbox", url: "url", email: "email", phone: "phone", person: "person", files: "files",
  relation: "relation", rollup: "rollup", formula: "text", created_time: "date", last_edited_time: "date",
  created_by: "person", last_edited_by: "person", checklist: "text", page: "text",
};
const DRIME_VIEW: Record<string, IRDatabaseViewType> = { grid: "grid", table: "grid", gallery: "gallery", board: "board", list: "list", calendar: "calendar", timeline: "calendar" };

function drimeDateText(v: any): string | null {
  if (v == null || v === "") return null;
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const s = v.start ?? v.date ?? v.start_date; const e = v.end ?? v.end_date ?? v.endDate;
    return s ? (e ? `${s} → ${e}` : String(s)) : null;
  }
  return String(v);
}

/** Drime database (GET schema + GET rows) -> IR. Exported for tests. */
export function drimeDatabaseToIR(schema: { id?: string; title?: string; fields: any[]; views?: any[] }, rows: any[], opts: { appOrigin?: string } = {}): IRDatabase {
  const fields = [...(schema.fields ?? [])].filter((f) => !f.deleted_at).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const primary = fields.find((f) => f.is_primary) ?? fields[0];
  const optionName = new Map<string, Map<string, string>>(); // field id -> option id -> name
  const properties: IRProperty[] = [];
  const nameOf = new Map<string, string>(); // field id -> property name
  const used = new Set<string>();
  for (const f of fields) {
    let name = String(f.name ?? "Untitled") || "Untitled";
    while (used.has(name)) name = `${name} (2)`;
    used.add(name);
    nameOf.set(f.id, name);
    if (f === primary) { properties.push({ name, type: "text", isTitle: true }); continue; }
    const type = DRIME_TO_IR[f.type] ?? "text";
    const prop: IRProperty = { name, type };
    if (f.type !== type) prop.sourceType = f.type;
    const cfg = f.config && !Array.isArray(f.config) ? f.config : {};
    if ((type === "select" || type === "multi_select") && Array.isArray(cfg.options)) {
      prop.options = cfg.options.map((o: any) => ({ name: String(o.name ?? o.id), ...(o.color ? { color: o.color } : {}) }));
      optionName.set(f.id, new Map(cfg.options.map((o: any) => [String(o.id), String(o.name ?? o.id)] as const)));
    }
    if (f.type === "relation" && cfg.database_id) prop.relationDbSourceId = String(cfg.database_id);
    if (f.type === "formula" || f.type === "rollup") prop.computed = f.type;
    properties.push(prop);
  }

  const outRows: IRRow[] = rows.map((r) => {
    const v = r.values ?? {};
    const cells: Record<string, IRCell> = {};
    const relations: Record<string, string[]> = {};
    const people: Record<string, { name: string; id?: string }[]> = {};
    for (const f of fields) {
      if (f === primary) continue;
      const name = nameOf.get(f.id)!;
      const raw = f.type === "created_time" ? (v[f.id] ?? r.created_at) : f.type === "last_edited_time" ? (v[f.id] ?? r.updated_at) : v[f.id];
      cells[name] = drimeCell(f, raw, optionName.get(f.id));
      if (f.type === "relation") {
        const ids = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((x: any) => (typeof x === "string" ? x : x?.id)).filter(Boolean);
        relations[name] = ids;
      }
      if ((f.type === "person" || f.type === "created_by" || f.type === "last_edited_by") && Array.isArray(raw)) {
        people[name] = raw.filter((p: any) => p?.name).map((p: any) => ({ name: String(p.name), ...(p.id ? { id: String(p.id) } : {}) }));
      }
    }
    let body: IRBlock[] | undefined;
    if (typeof v.__row_note === "string" && v.__row_note.length > 2) {
      try { const doc = JSON.parse(v.__row_note); if (Array.isArray(doc) && doc.length) body = blockNoteDocToIR(doc, opts); } catch { /* bodyless */ }
    }
    const row: IRRow = { title: String(primary ? (v[primary.id] ?? "") : "") || "Untitled", cells, sourceId: r.id };
    if (body) row.body = body;
    if (Object.keys(relations).length) row.relations = relations;
    if (Object.keys(people).length) row.people = people;
    if (r.updated_at) row.editedAt = r.updated_at;
    return row;
  });

  const views: IRView[] = [];
  for (const dv of schema.views ?? []) {
    const type = DRIME_VIEW[dv.type];
    if (!type) continue; // forms etc. have no counterpart
    const cfg = dv.config && !Array.isArray(dv.config) ? dv.config : {};
    const view: IRView = { name: dv.name ?? type, type };
    const filters = (cfg.filters ?? []).flatMap((f: any) => {
      const prop = nameOf.get(f.field_id); if (!prop) return [];
      let value = f.value;
      const opt = optionName.get(f.field_id);
      if (opt && value != null && value !== "") value = (Array.isArray(value) ? value : [value]).map((x: any) => opt.get(String(x)) ?? String(x));
      if (value && typeof value === "object" && !Array.isArray(value)) value = value.date ?? undefined;
      return [{ property: prop, operator: f.operator as IRFilterOperator, ...(value !== undefined && value !== "" ? { value } : {}) }];
    });
    if (filters.length) { view.filters = filters; view.filterMatch = cfg.filter_match === "or" ? "or" : "and"; }
    const sorts = (cfg.sorts ?? []).flatMap((s: any) => { const p = nameOf.get(s.field_id); return p ? [{ property: p, direction: s.direction === "desc" ? "desc" as const : "asc" as const }] : []; });
    if (sorts.length) view.sorts = sorts;
    const g = cfg.group?.field_id ?? cfg.board_group_field;
    if (g && nameOf.get(g)) view.groupBy = nameOf.get(g);
    if (Array.isArray(cfg.column_order) && cfg.column_order.length) view.order = cfg.column_order.map((id: string) => nameOf.get(id)).filter(Boolean);
    if (Array.isArray(cfg.visible_fields) && cfg.visible_fields.length) {
      const vis = new Set(cfg.visible_fields);
      view.hidden = fields.filter((f) => f !== primary && !vis.has(f.id)).map((f) => nameOf.get(f.id)!);
    }
    views.push(view);
  }

  const db: IRDatabase = { title: schema.title || "Untitled database", properties, rows: outRows, sourceId: schema.id };
  if (views.length) { db.views = views; db.viewType = views[0].type; }
  return db;
}

function drimeCell(f: any, raw: any, options?: Map<string, string>): IRCell {
  if (raw === undefined || raw === null || raw === "") return f.type === "checkbox" ? false : null;
  switch (f.type) {
    case "number": return typeof raw === "number" ? raw : (Number(raw) || null);
    case "checkbox": return raw === true || raw === "true" || raw === 1;
    case "select": { const id = Array.isArray(raw) ? raw[0] : raw; return id == null ? null : (options?.get(String(id)) ?? String(id)); }
    case "multi_select": return (Array.isArray(raw) ? raw : [raw]).map((x) => options?.get(String(x)) ?? String(x));
    case "date": case "created_time": case "last_edited_time": return drimeDateText(raw);
    case "person": case "created_by": case "last_edited_by":
      return Array.isArray(raw) ? raw.map((p: any) => p?.name ?? "").filter(Boolean).join(", ") || null : (typeof raw === "object" ? (raw.name ?? null) : String(raw));
    case "files": {
      const urls = (Array.isArray(raw) ? raw : [raw]).map((x: any) => (typeof x === "string" ? x : x?.url)).filter(Boolean);
      return urls.length ? urls : null;
    }
    case "relation": {
      const titles = (Array.isArray(raw) ? raw : [raw]).map((x: any) => (typeof x === "string" ? x : (x?.title || x?.id))).filter(Boolean);
      return titles.length ? titles.join(", ") : null;
    }
    case "checklist": return Array.isArray(raw) ? raw.map((i: any) => `${i?.done ? "☑" : "☐"} ${i?.text ?? ""}`).join(", ") : String(raw);
    default:
      if (typeof raw === "number" || typeof raw === "boolean") return f.type === "formula" || f.type === "rollup" ? raw as any : String(raw);
      return Array.isArray(raw) ? raw.map((x) => (typeof x === "object" ? (x?.title ?? x?.name ?? JSON.stringify(x)) : String(x))).join(", ") : (typeof raw === "object" ? JSON.stringify(raw) : String(raw));
  }
}

export type DrimeSourceOptions = {
  /** Load inline databases (schema + rows + row bodies) into child_database
   *  blocks so a target can recreate them. Default true. */
  databases?: boolean;
  /** Resolve sub-page titles from the sub-note when the block lacks one.
   *  Default true. */
  subPageTitles?: boolean;
};

export class DrimeSource implements SourceAdapter {
  readonly name = "drime";
  private client: DrimeClient;
  private opts: DrimeSourceOptions;
  constructor(client: DrimeClient, opts: DrimeSourceOptions = {}) { this.client = client; this.opts = opts; }

  async listPages(): Promise<PageRef[]> {
    const notes = await this.client.listNotes();
    return notes.map((n) => ({ id: n.id, title: n.title ?? "Untitled", url: this.client.pageUrl(n.id) }));
  }

  async getPage(id: string): Promise<IRPage> {
    const n = await this.client.getNote(id);
    let doc: any[] = [];
    try { doc = JSON.parse(n.content_json ?? "[]"); } catch { doc = []; }
    const iconStr = (n.icon && typeof n.icon === "object") ? (n.icon.emoji ?? n.icon.url) : n.icon;
    const coverStr = (n.cover && typeof n.cover === "object") ? n.cover.url : (typeof n.cover === "string" ? n.cover : undefined);
    const blocks = blockNoteDocToIR(doc, { appOrigin: this.client.appOrigin });
    await this.hydrate(blocks);
    return {
      title: n.title ?? "Untitled",
      icon: iconStr ?? undefined,
      ...(coverStr ? { cover: coverStr } : {}),
      blocks,
      sourceId: id,
      sourceUrl: this.client.pageUrl(id),
      ...(n.updated_at ? { editedAt: String(n.updated_at) } : {}),
    };
  }

  /** TreeSource alias. */
  getPageById(id: string): Promise<IRPage> { return this.getPage(id); }

  /** Read a Drime database into IR: fields -> properties (select options,
   *  relation targets), rows -> cells, `__row_note` -> row body, primary
   *  field -> title, views -> filters / sorts / grouping / hidden columns. */
  async getDatabase(dbId: string): Promise<IRDatabase> {
    const schema = await this.client.getDatabase(dbId);
    const rows = await this.client.listRows(dbId);
    const db = drimeDatabaseToIR(schema, rows, { appOrigin: this.client.appOrigin });
    db.sourceUrl = schema.note_id ? this.client.pageUrl(schema.note_id) : undefined;
    return db;
  }

  /** Sub-page titles and inline databases, recursively (columns, toggles). */
  private async hydrate(blocks: IRBlock[]): Promise<void> {
    for (const b of blocks) {
      if (b.type === "child_page" && b.sourceId && this.opts.subPageTitles !== false && (b.text?.[0]?.text ?? "Sub-page") === "Sub-page") {
        try { const sub = await this.client.getNote(b.sourceId); if (sub?.title) b.text = [{ text: String(sub.title) }]; } catch { /* keep generic */ }
      }
      if (b.type === "child_database" && b.sourceId && !b.database && this.opts.databases !== false) {
        try { b.database = await this.getDatabase(b.sourceId); b.text = [{ text: b.database.title }]; } catch { /* left as a placeholder */ }
      }
      if (b.children?.length) await this.hydrate(b.children);
    }
  }
}
