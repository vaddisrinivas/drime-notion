import type { IRPage, IRDatabase } from "../ir.ts";

/**
 * Strategy-pattern contracts. Any system that can be read becomes a
 * SourceAdapter; any system that can be written becomes a TargetAdapter.
 * Both sides only ever touch the canonical IR.
 */

export type PageRef = { id: string; title: string; url?: string };

export interface SourceAdapter {
  readonly name: string;
  /** Optional discovery. Not every source supports listing. */
  listPages?(): Promise<PageRef[]>;
  /** Fetch one page and normalize it to IR. */
  getPage(id: string): Promise<IRPage>;
  /** Fetch a database (schema + rows) and normalize it to IR. */
  getDatabase?(id: string): Promise<IRDatabase>;
}

export type WriteResult = { id: string; url: string; title: string };

export interface TargetAdapter {
  readonly name: string;
  /** Create a page in the target system from IR. */
  writePage(page: IRPage, opts?: Record<string, unknown>): Promise<WriteResult>;
  /** Create a database (schema + rows) in the target system from IR. */
  writeDatabase?(db: IRDatabase, opts?: Record<string, unknown>): Promise<WriteResult>;
}
