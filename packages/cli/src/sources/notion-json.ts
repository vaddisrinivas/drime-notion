import { readFile } from "node:fs/promises";
import type { IRPage, IRDatabase, SourceAdapter, PageRef } from "../../../core/src/index.ts";
import { notionBlocksToIR, notionPageTitle, notionDatabaseToIR } from "../../../core/src/index.ts";

/** Reads a Notion API JSON file: { page?, blocks: [...] } or a bare blocks array.
 *  File-based, so it lives in the CLI shell (the browser passes JSON directly). */
export class NotionJsonSource implements SourceAdapter {
  readonly name = "notion-json";
  private filePath: string;
  constructor(filePath: string) { this.filePath = filePath; }
  async listPages(): Promise<PageRef[]> {
    const p = await this.load();
    return [{ id: this.filePath, title: p.title }];
  }
  async getPage(_id?: string): Promise<IRPage> { return this.load(); }
  async getDatabase(_id?: string): Promise<IRDatabase> {
    const raw = JSON.parse(await readFile(this.filePath, "utf8"));
    const def = raw.database ?? raw.def ?? raw;
    const pages = raw.rows ?? raw.pages ?? raw.results ?? [];
    return notionDatabaseToIR(def, pages);
  }
  /** True if the JSON file describes a database rather than a page. */
  async isDatabase(): Promise<boolean> {
    const raw = JSON.parse(await readFile(this.filePath, "utf8"));
    return !!(raw.database || (raw.object === "database") || (raw.properties && (raw.rows || raw.results)));
  }
  private async load(): Promise<IRPage> {
    const raw = JSON.parse(await readFile(this.filePath, "utf8"));
    const blocks = Array.isArray(raw) ? raw : raw.blocks ?? [];
    const page = Array.isArray(raw) ? undefined : raw.page;
    return {
      title: raw.title ?? (page ? notionPageTitle(page) : "Imported from Notion"),
      icon: page?.icon?.emoji,
      blocks: notionBlocksToIR(blocks),
      sourceId: this.filePath,
    };
  }
}
