import type { IRBlock, IRBlockType, IRInline } from "../ir.ts";

/**
 * Notion API block objects -> IR.
 * Accepts the exact shape returned by the Notion REST API
 * (GET /v1/blocks/{id}/children), including nested `children` arrays.
 *
 * Full block-type coverage: text/headings/lists/to-do/toggle/quote/callout/
 * code/divider/image, plus columns, tables, equations, bookmarks & media
 * (embed/video/pdf/file/link_preview -> bookmark card), child pages and child
 * databases (carried with their Notion id for recursive migration), and synced
 * blocks (flattened into their content).
 */

function richToIR(rich: any[] | undefined): IRInline[] {
  if (!Array.isArray(rich)) return [];
  return rich.map((r) => {
    const a = r.annotations ?? {};
    return {
      text: r.plain_text ?? r.text?.content ?? r.equation?.expression ?? "",
      bold: !!a.bold,
      italic: !!a.italic,
      underline: !!a.underline,
      strikethrough: !!a.strikethrough,
      code: !!a.code,
      color: a.color && a.color !== "default" ? a.color : undefined,
      href: r.href ?? r.text?.link?.url ?? undefined,
    } as IRInline;
  });
}

const HEADINGS: Record<string, number> = { heading_1: 1, heading_2: 2, heading_3: 3 };

export function notionBlockToIR(nb: any): IRBlock | null {
  const t: string = nb.type;
  const data = nb[t] ?? {};
  // Children arrive top-level (API reads, `nb.children`) or nested under the
  // type key (create payloads / exports, `nb[type].children`). Accept both.
  const rawKids = nb.children ?? nb?.[nb?.type]?.children;
  const children: IRBlock[] = notionBlocksToIR(rawKids); // synced blocks flattened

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
    case "embed": case "video": case "pdf": case "file": case "audio": case "link_preview": {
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

export function notionBlocksToIR(blocks: any[]): IRBlock[] {
  const out: IRBlock[] = [];
  for (const nb of blocks ?? []) {
    // Synced blocks have no equivalent elsewhere: inline their content losslessly.
    if (nb?.type === "synced_block") { out.push(...notionBlocksToIR(nb.children ?? nb.synced_block?.children ?? [])); continue; }
    const ir = notionBlockToIR(nb);
    if (ir) out.push(ir);
  }
  return out;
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
