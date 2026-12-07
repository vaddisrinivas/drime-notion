/**
 * The two sides of a sync, behind small interfaces so the planner/runner is
 * testable with in-memory fakes:
 *  - NotionSide: read a page as IR (+ edit time, + "deleted"), and — when
 *    writable (official API) — replace a page's content and archive a page.
 *  - DrimeSide: read a note as IR (+ updated_at, + "deleted"), trash a note.
 * Writes TO Drime go through the migration engine (see run.ts), so the
 * sub-page / database wiring stays in one place.
 */
import type { IRBlock, IRPage } from "../ir.ts";
import { NotionSource, appendTree, type NotionClient } from "../adapters/notion.ts";
import type { NotionPublicSource } from "../adapters/notion-public.ts";
import type { DrimeClient } from "../adapters/drime.ts";
import { blockNoteDocToIR } from "../mapping/blocknote-to-ir.ts";
import { irBlocksToNotion } from "../mapping/ir-to-notion.ts";

export type SideRead =
  | { status: "ok"; page: IRPage; editedAt?: string }
  | { status: "deleted"; reason: string };

export interface NotionSide {
  readonly writable: boolean;
  /** Raw page fetch for the engine (throws on missing). */
  getPageById(id: string): Promise<IRPage>;
  getDatabase?(id: string): Promise<any>;
  /** Fetch with deletion detection (404 / archived -> "deleted"). */
  read(id: string): Promise<SideRead>;
  /** Replace the page's content + title/icon. Sub-page / database blocks are kept. */
  replace?(id: string, page: IRPage): Promise<void>;
  /** Move the page to Notion's trash. */
  archive?(id: string): Promise<void>;
}

export interface DrimeSide {
  read(noteId: string): Promise<SideRead>;
  trash(noteId: string): Promise<void>;
}

export class DeletedError extends Error {
  constructor(reason: string) { super(reason); this.name = "DeletedError"; }
}

const isNotFound = (e: any) => /\b404\b|object_not_found|No query results/i.test(String(e?.message ?? e));

/** Drop sub-page / inline-database blocks (they are separate entities in Notion). */
export function stripChildEntities(blocks: IRBlock[]): IRBlock[] {
  const out: IRBlock[] = [];
  for (const b of blocks) {
    if (b.type === "child_page" || b.type === "child_database") continue;
    out.push(b.children ? { ...b, children: stripChildEntities(b.children) } : b);
  }
  return out;
}

/** Official Notion API side (NOTION_TOKEN). Read + write. */
export function officialNotionSide(client: NotionClient): NotionSide {
  const src = new NotionSource(client);
  const getPageById = async (id: string): Promise<IRPage> => {
    const meta = await client.getPage(id);
    if (meta?.archived || meta?.in_trash) throw new DeletedError("archived in Notion");
    const page = await src.getPage(id);
    if (!page.editedAt && meta?.last_edited_time) page.editedAt = meta.last_edited_time;
    return page;
  };
  return {
    writable: true,
    getPageById,
    getDatabase: (id) => src.getDatabase(id),
    async read(id) {
      try { const page = await getPageById(id); return { status: "ok", page, editedAt: page.editedAt }; }
      catch (e: any) {
        if (e instanceof DeletedError) return { status: "deleted", reason: e.message };
        if (isNotFound(e)) return { status: "deleted", reason: "not found in Notion (404)" };
        throw e;
      }
    },
    async replace(id, page) {
      // Archive the current body, except sub-pages / databases (archiving those
      // would delete real Notion entities), then append the new body.
      const kids = await client.listChildren(id);
      for (const k of kids) {
        if (k.type === "child_page" || k.type === "child_database") continue;
        await client.call("DELETE", `/blocks/${k.id}`);
      }
      await appendTree(client, id, irBlocksToNotion(stripChildEntities(page.blocks)));
      const patch: Record<string, unknown> = {
        properties: { title: { title: [{ type: "text", text: { content: (page.title || "Untitled").slice(0, 2000) } }] } },
      };
      if (page.icon) patch.icon = /^https?:\/\//i.test(page.icon) ? { type: "external", external: { url: page.icon } } : { type: "emoji", emoji: page.icon };
      await client.patch(`/pages/${id}`, patch);
    },
    async archive(id) { await client.patch(`/pages/${id}`, { archived: true }); },
  };
}

/** Published-page scraper side (no token). Read-only. */
export function publicNotionSide(src: Pick<NotionPublicSource, "getPageById">): NotionSide {
  return {
    writable: false,
    getPageById: (id) => src.getPageById(id),
    async read(id) {
      try {
        const page = await src.getPageById(id);
        return { status: "ok", page, editedAt: page.editedAt };
      } catch (e: any) {
        if (/\b(400|403|404)\b/.test(String(e?.message ?? e))) return { status: "deleted", reason: `public page unavailable: ${String(e?.message ?? e).slice(0, 80)}` };
        throw e;
      }
    },
  };
}

/** Drime side. A trashed note answers 404 (verified live); `deleted_at` is
 *  honoured too in case a future API returns trashed notes. */
export function drimeSide(client: DrimeClient): DrimeSide {
  return {
    async read(noteId) {
      let n: any;
      try { n = await client.getNote(noteId); }
      catch (e: any) { if (isNotFound(e)) return { status: "deleted", reason: "not found in Drime (trashed)" }; throw e; }
      if (n?.deleted_at) return { status: "deleted", reason: "in Drime trash" };
      let doc: any[] = [];
      try { doc = JSON.parse(n?.content_json ?? "[]"); } catch { doc = []; }
      const iconStr = (n?.icon && typeof n.icon === "object") ? (n.icon.emoji ?? n.icon.url) : n?.icon;
      const page: IRPage = {
        title: n?.title ?? "Untitled",
        ...(iconStr ? { icon: iconStr } : {}),
        blocks: blockNoteDocToIR(Array.isArray(doc) ? doc : []),
        sourceId: noteId,
        sourceUrl: client.pageUrl(noteId),
        ...(n?.updated_at ? { editedAt: n.updated_at } : {}),
      };
      return { status: "ok", page, editedAt: n?.updated_at };
    },
    async trash(noteId) {
      try { await client.deleteNote(noteId); } catch (e) { if (!isNotFound(e)) throw e; }
    },
  };
}
