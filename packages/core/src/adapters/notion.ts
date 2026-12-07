import type { IRPage, IRDatabase } from "../ir.ts";
import type { SourceAdapter, TargetAdapter, WriteResult } from "./types.ts";
import { notionBlocksToIR, notionPageTitle } from "../mapping/notion-to-ir.ts";
import { irBlocksToNotion } from "../mapping/ir-to-notion.ts";
import { notionDatabaseToIR } from "../mapping/notion-db.ts";
import { irSchemaToNotion, irRowToNotion } from "../mapping/ir-to-notion-db.ts";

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
  async createDatabase(parentPageId: string, title: string, properties: Record<string, unknown>): Promise<any> {
    return this.post(`/databases`, {
      parent: { type: "page_id", page_id: parentPageId },
      title: [{ type: "text", text: { content: title || "Database" } }],
      properties,
    });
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

export class NotionSource implements SourceAdapter {
  readonly name = "notion";
  private client: NotionClient;
  constructor(client: NotionClient) { this.client = client; }
  async getPage(id: string): Promise<IRPage> {
    const page = await this.client.getPage(id);
    const blocks = await this.client.getChildren(id);
    return {
      title: notionPageTitle(page),
      icon: page?.icon?.emoji ?? page?.icon?.external?.url ?? page?.icon?.file?.url,
      cover: page?.cover?.external?.url ?? page?.cover?.file?.url,
      blocks: notionBlocksToIR(blocks),
      sourceId: id,
      sourceUrl: page?.url,
    };
  }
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
        const body = notionBlocksToIR(blocks);
        if (db.rows[i]) db.rows[i].sourceId = pages[i].id;
        if (body.length && db.rows[i]) db.rows[i].body = body;
      } catch { /* a row without a readable body is left bodyless */ }
    }
    return db;
  }
}

export class NotionTarget implements TargetAdapter {
  readonly name = "notion";
  private client: NotionClient;
  private parentPageId: string;
  constructor(client: NotionClient, parentPageId: string) { this.client = client; this.parentPageId = parentPageId; }
  async writePage(page: IRPage): Promise<WriteResult> {
    const all = irBlocksToNotion(page.blocks);
    const body: Record<string, unknown> = {
      parent: { page_id: this.parentPageId },
      properties: { title: { title: [{ text: { content: (page.title || "Untitled").slice(0, 2000) } }] } },
    };
    if (page.icon) body.icon = /^https?:\/\//i.test(page.icon) ? { external: { url: page.icon } } : { emoji: page.icon };
    if (page.cover) body.cover = { type: "external", external: { url: page.cover } };
    const j = await this.client.post(`/pages`, body);
    // Depth-safe, batch-safe body write (no 100-block or 2-level truncation).
    await appendTree(this.client, j.id, all);
    return { id: j.id, url: j.url, title: page.title || "Untitled" };
  }
  /** Create a real Notion database (schema + one page per row) under the parent. */
  async writeDatabase(db: IRDatabase): Promise<WriteResult> {
    const { schema } = irSchemaToNotion(db);
    const created = await this.client.createDatabase(this.parentPageId, db.title || "Database", schema);
    for (const row of db.rows) {
      const made = await this.client.createDatabaseRow(created.id, irRowToNotion(db, row));
      if (row.body?.length) await appendTree(this.client, made.id, irBlocksToNotion(row.body));
    }
    return { id: created.id, url: created.url, title: db.title || "Database" };
  }
}
