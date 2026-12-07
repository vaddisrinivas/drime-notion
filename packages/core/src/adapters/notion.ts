import type { IRPage, IRDatabase, IRBlock, IRInline } from "../ir.ts";
import { readableDate } from "../ir.ts";
import type { SourceAdapter, TargetAdapter, WriteResult } from "./types.ts";
import { notionBlocksToIR, notionPageTitle, notionReadContext, richToIR } from "../mapping/notion-to-ir.ts";
import { irBlocksToNotion } from "../mapping/ir-to-notion.ts";
import { notionDatabaseToIR } from "../mapping/notion-db.ts";
import { irSchemaToNotion, irRowToNotion, relationValue, type NotionRelationOptions } from "../mapping/ir-to-notion-db.ts";

/**
 * Notion adapter.
 *
 * Live mode (NotionClient): talks to the official Notion REST API with an
 * internal-integration token, recursively fetching block children.
 * File mode (NotionJsonSource): reads a saved Notion API JSON export so the
 * pipeline works (and is testable) without live credentials.
 */

export type NotionConfig = { token: string; version?: string };

/** Turn a Notion API error into an actionable message. */
export function notionErrorHint(status: number, code: string | undefined, path: string): string {
  if (status === 401) return "Notion token is invalid or revoked (check NOTION_TOKEN / extension settings).";
  if (status === 404 || code === "object_not_found") {
    return `Notion can't see ${path}. Share that page/database with your integration: open it in Notion → ••• → Connections → add your integration. (An integration only sees pages in its own workspace.)`;
  }
  if (status === 403 || code === "restricted_resource") return "Your Notion integration lacks a capability for this call (Settings → Capabilities: read/insert/update content).";
  if (status === 409) return "Notion reported a conflict (concurrent edit). Retry.";
  if (code === "validation_error") return "Notion rejected the payload (validation_error).";
  return "";
}

export class NotionClient {
  readonly token: string;
  readonly version: string;
  /** Minimum gap between requests (Notion's average limit is ~3 req/s). */
  minIntervalMs = 340;
  private lastAt = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(cfg: NotionConfig) {
    if (!cfg.token) throw new Error("NotionClient: token is required (NOTION_TOKEN).");
    this.token = cfg.token;
    this.version = cfg.version ?? "2022-06-28";
  }

  private throttle(): Promise<void> {
    // Serialize request starts so concurrent callers still respect the rate.
    const next = this.queue.then(async () => {
      const wait = this.lastAt + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastAt = Date.now();
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** One request with throttling + retry on 429/5xx/network errors. */
  async call(method: string, path: string, body?: unknown): Promise<any> {
    const url = /^https?:/.test(path) ? path : `https://api.notion.com/v1${path}`;
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Notion-Version": this.version,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e: any) {
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
        throw new Error(`Notion ${method} ${path} -> network error: ${e?.message ?? e}`);
      }
      const text = await res.text();
      let j: any = {};
      try { j = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
      if (res.ok) return j;
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        const ra = Number(res.headers.get("retry-after"));
        await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(1000 * 2 ** attempt, 20000)));
        continue;
      }
      const hint = notionErrorHint(res.status, j?.code, path);
      throw new Error(`Notion ${method} ${path} -> ${res.status}: ${j?.message ?? text.slice(0, 160)}${hint ? `\n  hint: ${hint}` : ""}`);
    }
  }

  req(path: string): Promise<any> { return this.call("GET", path); }
  post(path: string, body: unknown): Promise<any> { return this.call("POST", path, body); }
  patch(path: string, body: unknown): Promise<any> { return this.call("PATCH", path, body); }

  async me(): Promise<any> { return this.req(`/users/me`); }
  async getPage(id: string): Promise<any> { return this.req(`/pages/${id}`); }
  async getDatabaseDef(id: string): Promise<any> { return this.req(`/databases/${id}`); }
  async queryDatabase(id: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const body: any = { page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const j = await this.post(`/databases/${id}/query`, body);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    return out;
  }
  /** Search pages/databases the integration can see. */
  async search(query = "", filter?: "page" | "database"): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const body: any = { query, page_size: 100 };
      if (filter) body.filter = { property: "object", value: filter };
      if (cursor) body.start_cursor = cursor;
      const j = await this.post(`/search`, body);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    return out;
  }
  /** Create a database under a page. */
  async createDatabase(parentPageId: string, title: string, properties: Record<string, unknown>, opts: { inline?: boolean; icon?: string } = {}): Promise<any> {
    return this.post(`/databases`, {
      parent: { type: "page_id", page_id: parentPageId },
      title: [{ type: "text", text: { content: (title || "Database").slice(0, 2000) } }],
      properties,
      ...(opts.inline ? { is_inline: true } : {}),
      ...(opts.icon && !/^https?:/i.test(opts.icon) ? { icon: { type: "emoji", emoji: opts.icon } } : {}),
    });
  }
  /** Comments on a page or block (needs the integration's read-comments
   *  capability; a 403 surfaces as an error the caller can treat as "none"). */
  async listComments(blockId: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const q = `?block_id=${blockId}&page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`;
      const j = await this.req(`/comments${q}`);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    return out;
  }
  /** Create one row (page) inside a database. */
  async createDatabaseRow(databaseId: string, properties: Record<string, unknown>, children?: any[]): Promise<any> {
    return this.post(`/pages`, { parent: { database_id: databaseId }, properties, ...(children?.length ? { children } : {}) });
  }
  /** Append block children in batches of 100 (Notion's per-call cap). Returns the created blocks. */
  async appendChildren(blockId: string, children: any[]): Promise<any[]> {
    const created: any[] = [];
    for (let i = 0; i < children.length; i += 100) {
      const j = await this.patch(`/blocks/${blockId}/children`, { children: children.slice(i, i + 100) });
      created.push(...(j.results ?? []));
    }
    return created;
  }
  /** Children of a block, one level (no recursion). */
  async listChildren(id: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const q = cursor ? `?start_cursor=${cursor}&page_size=100` : `?page_size=100`;
      const j = await this.req(`/blocks/${id}/children${q}`);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    return out;
  }
  async getChildren(id: string): Promise<any[]> {
    const out = await this.listChildren(id);
    // recurse into children (child pages/databases are separate entities)
    for (const b of out) {
      if (b.has_children && b.type !== "child_page" && b.type !== "child_database") b.children = await this.getChildren(b.id);
    }
    return out;
  }
}

/**
 * Write a block tree under `parentId`, depth-safe. Notion's API rejects a
 * single request nested more than two levels deep, so each level is created
 * with its children stripped, then children are appended to the returned ids.
 * Tables (rows) and column lists (columns) must be created with their
 * structural children inline; deeper content is appended afterwards.
 */
export async function appendTree(client: NotionClient, parentId: string, blocks: any[]): Promise<void> {
  const shallow = (b: any): { block: any; deferred: any[] | null } => {
    const t = b.type;
    const body = b[t] ?? {};
    if (t === "table") return { block: b, deferred: null }; // rows inline, no deeper content
    if (t === "column_list") {
      // Columns inline, each column with its first-level blocks (stripped).
      const cols = (body.children ?? []).map((c: any) => ({
        ...c, column: { ...(c.column ?? {}), children: (c.column?.children ?? []).map((x: any) => stripKids(x)) },
      }));
      return { block: { ...b, column_list: { ...body, children: cols } }, deferred: body.children ?? [] };
    }
    const kids = body.children;
    if (!kids?.length) return { block: b, deferred: null };
    const { children, ...rest } = body;
    return { block: { ...b, [t]: rest }, deferred: kids };
  };
  const stripKids = (b: any): any => {
    const t = b.type; const body = b[t] ?? {};
    if (!body.children || t === "table") return b;
    const { children, ...rest } = body;
    return { ...b, [t]: rest };
  };

  for (let i = 0; i < blocks.length; i += 100) {
    const batch = blocks.slice(i, i + 100).map(shallow);
    const created = await client.appendChildren(parentId, batch.map((x) => x.block));
    for (let k = 0; k < batch.length; k++) {
      const def = batch[k].deferred;
      const made = created[k];
      if (!def?.length || !made?.id) continue;
      if (batch[k].block.type === "column_list") {
        // Fetch the created columns, then each column's created first-level
        // blocks, and append the grandchildren that were stripped.
        const cols = await client.listChildren(made.id);
        for (let c = 0; c < def.length && c < cols.length; c++) {
          const want: any[] = def[c].column?.children ?? [];
          if (!want.some((x) => (x[x.type]?.children ?? []).length)) continue;
          const have = await client.listChildren(cols[c].id);
          for (let m = 0; m < want.length && m < have.length; m++) {
            const gk = want[m][want[m].type]?.children;
            if (gk?.length) await appendTree(client, have[m].id, gk);
          }
        }
      } else {
        await appendTree(client, made.id, def);
      }
    }
  }
}

export type NotionSourceOptions = {
  /** Append page comments as callouts (one per discussion, author + time).
   *  "blocks" also reads comments on each top-level block. Needs the
   *  integration's read-comments capability; without it (403) comments are
   *  skipped silently. Default true. */
  comments?: boolean | "blocks";
  /** Replace related-page ids in relation cells with their titles (one GET
   *  per distinct related page, capped). Default true. */
  relationTitles?: boolean;
};

/** Callouts for Notion comment threads: one per discussion, first comment as
 *  the callout text ("Author · date: text"), replies as child paragraphs. */
export function commentsToIR(comments: any[], nameOf: (userId: string | undefined, c: any) => string): IRBlock[] {
  const byDisc = new Map<string, any[]>();
  for (const c of comments ?? []) {
    const k = c.discussion_id ?? c.id;
    if (!byDisc.has(k)) byDisc.set(k, []);
    byDisc.get(k)!.push(c);
  }
  const line = (c: any): IRInline[] => {
    const who = nameOf(c.created_by?.id, c);
    const when = c.created_time ? readableDate(String(c.created_time).slice(0, 16)) : "";
    return [{ text: `${who}${when ? ` · ${when}` : ""}: `, bold: true }, ...richToIR(c.rich_text)];
  };
  const out: IRBlock[] = [];
  for (const thread of byDisc.values()) {
    thread.sort((a, b) => String(a.created_time).localeCompare(String(b.created_time)));
    const [first, ...replies] = thread;
    out.push({
      type: "callout", emoji: "💬", text: line(first),
      ...(replies.length ? { children: replies.map((r) => ({ type: "paragraph" as const, text: line(r) })) } : {}),
    });
  }
  return out;
}

export class NotionSource implements SourceAdapter {
  readonly name = "notion";
  private client: NotionClient;
  private opts: NotionSourceOptions;
  /** Shared across pages so repeated synced blocks are kept once. */
  readonly readContext = notionReadContext();
  private commentsDenied = false;
  private userNames = new Map<string, string>();
  constructor(client: NotionClient, opts: NotionSourceOptions = {}) { this.client = client; this.opts = opts; }
  async getPage(id: string): Promise<IRPage> {
    const page = await this.client.getPage(id);
    const blocks = await this.client.getChildren(id);
    this.readContext.pageId = id;
    this.readContext.pageUrl = page?.url;
    const ir = notionBlocksToIR(blocks, this.readContext);
    if (this.opts.comments !== false) ir.push(...(await this.comments(id, this.opts.comments === "blocks" ? blocks.map((b: any) => b.id).filter(Boolean) : [])));
    return {
      title: notionPageTitle(page),
      icon: page?.icon?.emoji ?? page?.icon?.external?.url ?? page?.icon?.file?.url,
      cover: page?.cover?.external?.url ?? page?.cover?.file?.url,
      blocks: ir,
      sourceId: id,
      sourceUrl: page?.url,
      // No page-level editedAt: Notion's last_edited_time is minute-granular,
      // so an edit in the same minute as a migrate would look "unchanged".
      // The sync sides add it where they can fall back to content hashes.
    };
  }

  /** Comment threads on the page (and optionally its blocks) as callouts.
   *  A 403 (no read-comments capability) disables further comment reads. */
  private async comments(pageId: string, blockIds: string[]): Promise<IRBlock[]> {
    if (this.commentsDenied) return [];
    const all: any[] = [];
    for (const id of [pageId, ...blockIds]) {
      try { all.push(...await this.client.listComments(id)); }
      catch (e: any) {
        if (/\b403\b/.test(String(e?.message))) { this.commentsDenied = true; return []; }
        // any other failure: skip this block's comments
      }
    }
    if (!all.length) return [];
    for (const c of all) {
      const uid = c.created_by?.id;
      if (uid && !this.userNames.has(uid)) {
        try { const u = await this.client.req(`/users/${uid}`); this.userNames.set(uid, u?.name || "Notion user"); }
        catch { this.userNames.set(uid, c.created_by?.name || "Notion user"); }
      }
    }
    return commentsToIR(all, (uid, c) => (uid && this.userNames.get(uid)) || c.created_by?.name || "Notion user");
  }

  /** Whether the last comment read was refused for lack of capability. */
  get commentsUnavailable(): boolean { return this.commentsDenied; }
  /** Pages the integration can see (Notion search). */
  async listPages(): Promise<{ id: string; title: string; url?: string }[]> {
    const res = await this.client.search("", "page");
    return res.map((p: any) => ({ id: p.id, title: notionPageTitle(p) || "Untitled", url: p.url }));
  }
  /** TreeSource alias used by the recursive migrator. */
  getPageById(id: string): Promise<IRPage> { return this.getPage(id); }
  async getDatabase(id: string): Promise<IRDatabase> {
    const def = await this.client.getDatabaseDef(id);
    const pages = await this.client.queryDatabase(id);
    const db = notionDatabaseToIR(def, pages);
    // Notion rows ARE pages: pull each row's page body so it carries over as the
    // Drime row-note. Rows map 1:1 with `pages` in order.
    for (let i = 0; i < pages.length; i++) {
      try {
        const blocks = await this.client.getChildren(pages[i].id);
        this.readContext.pageId = pages[i].id;
        this.readContext.pageUrl = pages[i].url;
        const body = notionBlocksToIR(blocks, this.readContext);
        if (db.rows[i]) db.rows[i].sourceId = pages[i].id;
        if (body.length && db.rows[i]) db.rows[i].body = body;
      } catch { /* a row without a readable body is left bodyless */ }
    }
    if (this.opts.relationTitles !== false) await this.relationTitles(db, pages);
    return db;
  }

  /** Relation cells arrive as page ids: swap in the related pages' titles
   *  (rows of this database are known already; others are fetched, capped). */
  private async relationTitles(db: IRDatabase, pages: any[], cap = 100): Promise<void> {
    const rel = db.properties.filter((p) => p.type === "relation");
    if (!rel.length) return;
    const titles = new Map<string, string>();
    db.rows.forEach((r, i) => { if (pages[i]?.id) titles.set(pages[i].id, r.title); });
    let fetched = 0;
    for (const row of db.rows) {
      for (const p of rel) {
        const ids = row.relations?.[p.name] ?? [];
        if (!ids.length) continue;
        for (const id of ids) {
          if (titles.has(id) || fetched >= cap) continue;
          fetched++;
          try { titles.set(id, notionPageTitle(await this.client.getPage(id))); } catch { /* keep id */ }
        }
        row.cells[p.name] = ids.map((id) => titles.get(id) ?? id).join(", ");
      }
    }
  }
}

type WrittenDb = { notionId: string; db: IRDatabase; rowPages: (string | undefined)[]; linked: Set<string> };

export type NotionWriteOptions = {
  /** Load a database for a child_database block that carries only its source
   *  id (e.g. from a source that does not hydrate inline databases). */
  resolveDatabase?: (sourceId: string) => Promise<IRDatabase | undefined>;
};

export class NotionTarget implements TargetAdapter {
  readonly name = "notion";
  private client: NotionClient;
  private parentPageId: string;
  /** Source database id -> created Notion database, for relations. */
  private written: WrittenDb[] = [];
  private dbIds = new Map<string, string>();
  private rowIds = new Map<string, string>();
  constructor(client: NotionClient, parentPageId: string) { this.client = client; this.parentPageId = parentPageId; }

  private relOpts(): NotionRelationOptions {
    return { dbTarget: (s) => this.dbIds.get(s), rowTarget: (s) => this.rowIds.get(s) };
  }

  /** Create a page under the parent. Inline databases in the body (blocks of
   *  type child_database carrying a `database`, or resolvable through
   *  `opts.resolveDatabase`) are recreated as real inline Notion databases —
   *  rows, row bodies and relations included — at their position in the page
   *  (top level) or after the body (when nested in columns/toggles, where
   *  Notion cannot host a database). */
  async writePage(page: IRPage, opts: NotionWriteOptions = {}): Promise<WriteResult> {
    const body: Record<string, unknown> = {
      parent: { page_id: this.parentPageId },
      properties: { title: { title: [{ text: { content: (page.title || "Untitled").slice(0, 2000) } }] } },
    };
    if (page.icon) body.icon = /^https?:\/\//i.test(page.icon) ? { external: { url: page.icon } } : { emoji: page.icon };
    if (page.cover) body.cover = { type: "external", external: { url: page.cover } };
    const j = await this.client.post(`/pages`, body);

    const dbOf = async (b: IRBlock): Promise<IRDatabase | undefined> => {
      if (b.database) return b.database;
      if (b.sourceId && opts.resolveDatabase) { try { return await opts.resolveDatabase(b.sourceId); } catch { return undefined; } }
      return undefined;
    };
    // Depth-safe, batch-safe body write (no 100-block or 2-level truncation),
    // split around top-level inline databases so they keep their position.
    let pending: IRBlock[] = [];
    const flush = async () => { if (pending.length) await appendTree(this.client, j.id, irBlocksToNotion(pending)); pending = []; };
    const nested: IRBlock[] = [];
    for (const b of page.blocks) {
      if (b.type === "child_database") {
        const db = await dbOf(b);
        if (db) { await flush(); await this.writeDatabaseUnder(j.id, db, true); continue; }
      } else if (b.children?.length) {
        nested.push(...collectDbBlocks(b.children));
      }
      pending.push(b);
    }
    await flush();
    for (const b of nested) {
      const db = await dbOf(b);
      if (db) await this.writeDatabaseUnder(j.id, db, true);
    }
    await this.linkRelations();
    return { id: j.id, url: j.url, title: page.title || "Untitled" };
  }

  /** Create a real Notion database (schema + one page per row) under the parent. */
  async writeDatabase(db: IRDatabase): Promise<WriteResult> {
    const created = await this.writeDatabaseUnder(this.parentPageId, db, false);
    await this.linkRelations();
    return { id: created.id, url: created.url, title: db.title || "Database" };
  }

  private async writeDatabaseUnder(parentId: string, db: IRDatabase, inline: boolean): Promise<any> {
    const { schema } = irSchemaToNotion(db, this.relOpts());
    const created = await this.client.createDatabase(parentId, db.title || "Database", schema, { inline, icon: db.icon });
    if (db.sourceId) this.dbIds.set(db.sourceId, created.id);
    const linked = new Set(db.properties.filter((p) => p.type === "relation" && p.relationDbSourceId && this.dbIds.has(p.relationDbSourceId) && p.relationDbSourceId !== db.sourceId).map((p) => p.name));
    // A relation to a database written earlier in this run is real right away
    // (its rows are known); others are linked by linkRelations().
    const opts = this.relOpts();
    const rowOpts: NotionRelationOptions = { dbTarget: (s) => (s === db.sourceId ? undefined : opts.dbTarget!(s)), rowTarget: opts.rowTarget };
    const rowPages: (string | undefined)[] = [];
    for (const row of db.rows) {
      const made = await this.client.createDatabaseRow(created.id, irRowToNotion(db, row, rowOpts));
      rowPages.push(made?.id);
      if (row.sourceId && made?.id) this.rowIds.set(row.sourceId, made.id);
      if (row.body?.length) await appendTree(this.client, made.id, irBlocksToNotion(row.body));
    }
    this.written.push({ notionId: created.id, db, rowPages, linked });
    return created;
  }

  /**
   * Relations pass: every relation column whose target database has now been
   * written becomes a real Notion relation (the rich_text placeholder column is
   * replaced) and each row gets its related pages. Columns pointing at
   * databases that were never written stay as readable text. Returns how many
   * columns were linked. Called automatically by writePage / writeDatabase;
   * call again after writing several databases separately.
   */
  async linkRelations(): Promise<number> {
    let n = 0;
    const opts = this.relOpts();
    for (const w of this.written) {
      for (const p of w.db.properties) {
        if (p.type !== "relation" || !p.relationDbSourceId || w.linked.has(p.name)) continue;
        const target = this.dbIds.get(p.relationDbSourceId);
        if (!target) continue;
        // Replace the placeholder column (created as rich_text) with a relation.
        await this.client.patch(`/databases/${w.notionId}`, { properties: { [p.name]: null } });
        await this.client.patch(`/databases/${w.notionId}`, { properties: { [p.name]: { relation: { database_id: target, single_property: {} } } } });
        for (let i = 0; i < w.db.rows.length; i++) {
          const pid = w.rowPages[i];
          const v = relationValue(w.db.rows[i], p.name, opts);
          if (pid && v.relation.length) await this.client.patch(`/pages/${pid}`, { properties: { [p.name]: v } });
        }
        w.linked.add(p.name);
        n++;
      }
    }
    return n;
  }
}

function collectDbBlocks(blocks: IRBlock[]): IRBlock[] {
  const out: IRBlock[] = [];
  for (const b of blocks) {
    if (b.type === "child_database") out.push(b);
    if (b.children?.length) out.push(...collectDbBlocks(b.children));
  }
  return out;
}
