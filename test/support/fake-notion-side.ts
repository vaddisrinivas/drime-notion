/**
 * In-memory NotionSide for sync tests: pages with editedAt (a ticking clock),
 * archive / delete, and a `replace` that behaves like the official side
 * (keeps sub-page blocks, replaces the rest, bumps editedAt).
 */
import type { IRPage, IRBlock, NotionSide, SideRead } from "../../packages/core/src/index.ts";
import { stripChildEntities } from "../../packages/core/src/index.ts";

export const para = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });
export const child = (id: string, t: string): IRBlock => ({ type: "child_page", sourceId: id, text: [{ text: t }] });

export function fakeNotionSide(init: Record<string, IRPage>, opts: { writable?: boolean } = {}) {
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const tick = () => new Date((clock += 60_000)).toISOString();
  const pages = new Map<string, IRPage & { archived?: boolean }>();
  for (const [id, p] of Object.entries(init)) pages.set(id, { ...structuredClone(p), sourceId: id, editedAt: p.editedAt ?? tick() });
  const calls = { reads: [] as string[], replaced: [] as string[], archived: [] as string[] };

  const getPageById = async (id: string): Promise<IRPage> => {
    calls.reads.push(id);
    const p = pages.get(id);
    if (!p) throw new Error(`Notion GET /pages/${id} -> 404: not found`);
    if (p.archived) throw new Error(`Notion GET /pages/${id} -> 404: archived`);
    const { archived, ...rest } = p;
    return structuredClone(rest);
  };
  const side: NotionSide = {
    writable: opts.writable ?? true,
    getPageById,
    async read(id): Promise<SideRead> {
      const p = pages.get(id);
      if (!p) return { status: "deleted", reason: "not found in Notion (404)" };
      if (p.archived) return { status: "deleted", reason: "archived in Notion" };
      const page = await getPageById(id);
      return { status: "ok", page, editedAt: page.editedAt };
    },
    ...((opts.writable ?? true) ? {
      async replace(id: string, page: IRPage) {
        calls.replaced.push(id);
        const p = pages.get(id)!;
        const kept = p.blocks.filter((b) => b.type === "child_page" || b.type === "child_database");
        p.blocks = [...kept, ...stripChildEntities(structuredClone(page.blocks))];
        p.title = page.title; if (page.icon) p.icon = page.icon;
        p.editedAt = tick();
      },
      async archive(id: string) { calls.archived.push(id); pages.get(id)!.archived = true; },
    } : {}),
  };
  return {
    side, pages, calls,
    /** Simulate a user edit in Notion. */
    edit(id: string, fn: (p: IRPage) => void) { const p = pages.get(id)!; fn(p); p.editedAt = tick(); },
    /** Simulate a touch: editedAt moves, content doesn't. */
    touch(id: string) { pages.get(id)!.editedAt = tick(); },
    now: () => new Date(clock).toISOString(),
    tick,
  };
}
