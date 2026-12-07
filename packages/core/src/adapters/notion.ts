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

export class NotionClient {
  readonly token: string;
  readonly version: string;
  constructor(cfg: NotionConfig) {
    if (!cfg.token) throw new Error("NotionClient: token is required (NOTION_TOKEN).");
    this.token = cfg.token;
    this.version = cfg.version ?? "2022-06-28";
  }
  async req(path: string): Promise<any> {
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Notion-Version": this.version,
        Accept: "application/json",
      },
    });
    const j = await res.json();
    if (!res.ok) throw new Error(`Notion GET ${path} -> ${res.status}: ${(j as any)?.message ?? ""}`);
    return j;
  }
  async getPage(id: string): Promise<any> { return this.req(`/pages/${id}`); }
  async getDatabaseDef(id: string): Promise<any> { return this.req(`/databases/${id}`); }
  async queryDatabase(id: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const body: any = { page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const res = await fetch(`https://api.notion.com/v1/databases/${id}/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": this.version, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j: any = await res.json();
      if (!res.ok) throw new Error(`Notion query database -> ${res.status}: ${j?.message ?? ""}`);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    return out;
  }
  async post(path: string, body: unknown): Promise<any> {
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": this.version, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j: any = await res.json();
    if (!res.ok) throw new Error(`Notion POST ${path} -> ${res.status}: ${j?.message ?? ""}`);
    return j;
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
  async createDatabaseRow(databaseId: string, properties: Record<string, unknown>): Promise<any> {
    return this.post(`/pages`, { parent: { database_id: databaseId }, properties });
  }
  /** Append block children in batches of 100 (Notion's per-call cap). */
  async appendChildren(blockId: string, children: any[]): Promise<void> {
    for (let i = 0; i < children.length; i += 100) {
      const res = await fetch(`https://api.notion.com/v1/blocks/${blockId}/children`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": this.version, "Content-Type": "application/json" },
        body: JSON.stringify({ children: children.slice(i, i + 100) }),
      });
      const j: any = await res.json();
      if (!res.ok) throw new Error(`Notion append children -> ${res.status}: ${j?.message ?? ""}`);
    }
  }
  async getChildren(id: string): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const q = cursor ? `?start_cursor=${cursor}&page_size=100` : `?page_size=100`;
      const j = await this.req(`/blocks/${id}/children${q}`);
      out.push(...(j.results ?? []));
      cursor = j.has_more ? j.next_cursor : undefined;
    } while (cursor);
    // recurse into children
    for (const b of out) {
      if (b.has_children) b.children = await this.getChildren(b.id);
    }
    return out;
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
      properties: { title: { title: [{ text: { content: page.title || "Untitled" } }] } },
      children: all.slice(0, 100), // Notion caps page-create at 100 children
    };
    if (page.icon) body.icon = /^https?:\/\//i.test(page.icon) ? { external: { url: page.icon } } : { emoji: page.icon };
    if (page.cover) body.cover = { type: "external", external: { url: page.cover } };
    const res = await fetch(`https://api.notion.com/v1/pages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.client.token}`,
        "Notion-Version": this.client.version,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const j: any = await res.json();
    if (!res.ok) throw new Error(`Notion create page -> ${res.status}: ${j?.message ?? ""}`);
    // Append any blocks beyond the first 100 (long pages no longer truncate).
    if (all.length > 100) await this.client.appendChildren(j.id, all.slice(100));
    return { id: j.id, url: j.url, title: page.title || "Untitled" };
  }
  /** Create a real Notion database (schema + one page per row) under the parent. */
  async writeDatabase(db: IRDatabase): Promise<WriteResult> {
    const { schema } = irSchemaToNotion(db);
    const created = await this.client.createDatabase(this.parentPageId, db.title || "Database", schema);
    for (const row of db.rows) {
      await this.client.createDatabaseRow(created.id, irRowToNotion(db, row));
    }
    return { id: created.id, url: created.url, title: db.title || "Database" };
  }
}
