import type { IRBlock, IRBlockType, IRInline, IRFileKind } from "../ir.ts";
import { readableDate } from "../ir.ts";
import { fileNameOf } from "./ir-to-blocknote.ts";

/**
 * Notion API block objects -> IR.
 * Accepts the exact shape returned by the Notion REST API
 * (GET /v1/blocks/{id}/children), including nested `children` arrays.
 *
 * Full block-type coverage: text/headings/lists/to-do/toggle/quote/callout/
 * code/divider/image, plus columns, tables, equations, bookmarks, attachments
 * (file/pdf/video/audio -> `file`, re-hosted by the target; web embeds ->
 * bookmark card), child pages and child databases (carried with their Notion
 * id for recursive migration), mentions, and synced blocks (first occurrence
 * kept, later ones point at it when a read context is given).
 */

/** Notion rich text -> IR runs. Mentions keep a readable form: a page or
 *  database mention links to the source page (re-pointed at the migrated page
 *  by the migrator), a date mention becomes a readable date, a user mention
 *  the person's name. */
export function richToIR(rich: any[] | undefined): IRInline[] {
  if (!Array.isArray(rich)) return [];
  return rich.map((r) => {
    const a = r.annotations ?? {};
    const span: IRInline = {
      text: r.plain_text ?? r.text?.content ?? r.equation?.expression ?? "",
      bold: !!a.bold,
      italic: !!a.italic,
      underline: !!a.underline,
      strikethrough: !!a.strikethrough,
      code: !!a.code,
      color: a.color && a.color !== "default" ? a.color : undefined,
      href: r.href ?? r.text?.link?.url ?? undefined,
    };
    if (r.type === "mention" && r.mention) {
      const m = r.mention;
      if (m.type === "page" || m.type === "database") {
        const id = String(m[m.type]?.id ?? "");
        if (id) {
          span.mention = { type: m.type, id };
          span.href = span.href ?? `https://www.notion.so/${id.replace(/-/g, "")}`;
        }
      } else if (m.type === "date" && m.date?.start) {
        span.mention = { type: "date", start: m.date.start, ...(m.date.end ? { end: m.date.end } : {}) };
        span.text = readableDate(m.date.start, m.date.end ?? undefined);
        span.href = undefined;
      } else if (m.type === "user") {
        const u = m.user ?? {};
        const name = u.name ?? String(span.text).replace(/^@/, "");
        span.mention = { type: "user", ...(u.id ? { id: u.id } : {}), ...(name ? { name } : {}), ...(u.person?.email ? { email: u.person.email } : {}) };
        span.text = name || "someone";
        span.href = undefined;
      }
    }
    return span;
  });
}

/** State shared across the pages of one read, so a synced block's content is
 *  kept once (its first occurrence) and later copies become a pointer. */
export type NotionReadContext = {
  /** synced source block id -> where its content was first kept */
  synced: Map<string, { pageId?: string; pageUrl?: string }>;
  pageId?: string;
  pageUrl?: string;
};
export function notionReadContext(): NotionReadContext { return { synced: new Map() }; }

/** Direct-file urls (as opposed to web pages such as a YouTube watch url). */
const FILE_EXT = /\.(pdf|mp4|mov|webm|m4v|avi|mkv|mp3|wav|m4a|ogg|oga|flac|aac|zip|gz|tgz|7z|rar|docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|odp|json|xml|epub|psd|sketch|fig|key)$/i;
export function isDirectFileUrl(url: string | undefined): boolean {
  if (!url) return false;
  try { return FILE_EXT.test(new URL(url).pathname); } catch { return FILE_EXT.test(url.split(/[?#]/)[0]); }
}

const HEADINGS: Record<string, number> = { heading_1: 1, heading_2: 2, heading_3: 3 };

export function notionBlockToIR(nb: any, ctx?: NotionReadContext): IRBlock | null {
  const t: string = nb.type;
  const data = nb[t] ?? {};
  // Children arrive top-level (API reads, `nb.children`) or nested under the
  // type key (create payloads / exports, `nb[type].children`). Accept both.
  const rawKids = nb.children ?? nb?.[nb?.type]?.children;
  const children: IRBlock[] = notionBlocksToIR(rawKids, ctx);

  const base = (type: IRBlockType, extra: Partial<IRBlock> = {}): IRBlock => ({
    type,
    text: richToIR(data.rich_text),
    ...(children.length ? { children } : {}),
    ...extra,
  });

  if (t in HEADINGS) return base("heading", { level: HEADINGS[t] });
  switch (t) {
    case "paragraph": return base("paragraph");
    case "bulleted_list_item": return base("bulleted_list_item");
    case "numbered_list_item": return base("numbered_list_item");
    case "to_do": return base("to_do", { checked: !!data.checked });
    case "toggle": return base("toggle");
    case "quote": return base("quote");
    case "callout": return base("callout", { emoji: data.icon?.emoji });
    case "code": return base("code", { language: data.language ?? "text" });
    case "divider": return { type: "divider" };
    case "image": {
      const url = data.type === "external" ? data.external?.url : data.file?.url;
      return { type: "image", url, caption: richToIR(data.caption).map((i) => i.text).join("") };
    }
    case "column_list": return { type: "column_list", ...(children.length ? { children } : {}) };
    case "column": return { type: "column", width: data.width_ratio, ...(children.length ? { children } : {}) };
    case "table": {
      // Cells live on the raw table_row children, not in the mapped IR children.
      const rows = (rawKids ?? []).map((r: any) => (r.table_row?.cells ?? []).map((cell: any) => richToIR(cell)));
      return { type: "table", tableRows: rows };
    }
    case "table_row": return null; // consumed by the table above
    case "equation": return { type: "equation", latex: data.expression ?? "" };
    case "bookmark": return { type: "bookmark", url: data.url, text: richToIR(data.caption) };
    case "video": case "pdf": case "file": case "audio": {
      // Notion-hosted uploads and direct file links are real attachments
      // (re-hosted by the target); external web pages (YouTube...) stay cards.
      const url: string | undefined = data.external?.url ?? data.file?.url ?? data.url;
      if (data.type === "file" || isDirectFileUrl(url)) {
        const kind: IRFileKind = t === "pdf" || (t === "file" && /\.pdf(?:$|[?#])/i.test(url ?? "")) ? "pdf" : (t as IRFileKind);
        const cap = richToIR(data.caption);
        return { type: "file", fileKind: kind, url, name: data.name || fileNameOf(url), ...(cap.length ? { text: cap } : {}) };
      }
      return { type: "bookmark", url, text: richToIR(data.caption) };
    }
    case "embed": case "link_preview": {
      const url = data.url ?? data.external?.url ?? data.file?.url;
      return { type: "bookmark", url, text: richToIR(data.caption) };
    }
    case "child_page": return { type: "child_page", sourceId: nb.id, text: [{ text: data.title ?? "Untitled" }] };
    case "child_database": return { type: "child_database", sourceId: nb.id, text: [{ text: data.title ?? "Database" }] };
    case "table_of_contents": return null; // auto-regenerates from headings in the target; omit
    default:
      // Unknown block with text or children: keep it rather than drop it.
      if (Array.isArray(data.rich_text) && data.rich_text.length) return base("paragraph");
      if (children.length) return { type: "paragraph", text: [], children };
      return null;
  }
}

export function notionBlocksToIR(blocks: any[], ctx?: NotionReadContext): IRBlock[] {
  const out: IRBlock[] = [];
  for (const nb of blocks ?? []) {
    if (nb?.type === "synced_block") { out.push(...syncedToIR(nb, ctx)); continue; }
    const ir = notionBlockToIR(nb, ctx);
    if (ir) out.push(ir);
  }
  return out;
}

/** Synced blocks: the first occurrence of a synced source keeps its content
 *  (inlined); every later occurrence becomes a callout linking to the page
 *  where the content was kept, instead of a duplicate copy. Without a context
 *  every occurrence is inlined (stateless conversion). */
function syncedToIR(nb: any, ctx?: NotionReadContext): IRBlock[] {
  const kids = nb.children ?? nb.synced_block?.children ?? [];
  const srcId: string | undefined = nb.synced_block?.synced_from?.block_id ?? nb.id;
  if (!ctx || !srcId) return notionBlocksToIR(kids, ctx);
  const first = ctx.synced.get(srcId);
  if (!first) {
    ctx.synced.set(srcId, { pageId: ctx.pageId, pageUrl: ctx.pageUrl });
    return notionBlocksToIR(kids, ctx);
  }
  return [syncedPointer(first)];
}

/** The callout that stands in for a repeated synced block. */
export function syncedPointer(first: { pageId?: string; pageUrl?: string }): IRBlock {
  const link: IRInline = first.pageId
    ? { text: "the original", href: first.pageUrl ?? `https://www.notion.so/${first.pageId.replace(/-/g, "")}`, mention: { type: "page", id: first.pageId } }
    : { text: "the original" };
  return { type: "callout", emoji: "🔁", text: [{ text: "Synced block — content kept with " }, link] };
}

/** Extract a title from a Notion page object's properties. */
export function notionPageTitle(page: any): string {
  const props = page?.properties ?? {};
  for (const key of Object.keys(props)) {
    const p = props[key];
    if (p?.type === "title") return (p.title ?? []).map((r: any) => r.plain_text).join("") || "Untitled";
  }
  // database row or page without a title property
  if (Array.isArray(page?.title)) return page.title.map((r: any) => r.plain_text).join("");
  return "Untitled";
}
