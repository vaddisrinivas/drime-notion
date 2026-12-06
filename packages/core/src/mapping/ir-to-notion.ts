import type { IRBlock, IRInline } from "../ir.ts";

/**
 * IR -> Notion API block objects (the Drime/other -> Notion direction).
 * Full coverage incl. columns, tables, equations and bookmarks.
 */

function richOf(text: IRInline[] | undefined): any[] {
  if (!text) return [];
  return text.map((i) => ({
    type: "text",
    text: { content: i.text, link: i.href ? { url: i.href } : null },
    annotations: {
      bold: !!i.bold, italic: !!i.italic, underline: !!i.underline,
      strikethrough: !!i.strikethrough, code: !!i.code, color: i.color ?? "default",
    },
  }));
}

export function irBlockToNotion(b: IRBlock): any {
  const rich = richOf(b.text);
  const kids = (b.children ?? []).map(irBlockToNotion);
  const wrap = (type: string, extra: any = {}) => ({
    object: "block",
    type,
    [type]: { rich_text: rich, ...extra, ...(kids.length ? { children: kids } : {}) },
  });

  switch (b.type) {
    case "heading": return wrap(`heading_${Math.min(Math.max(b.level ?? 1, 1), 3)}`);
    case "paragraph": return wrap("paragraph");
    case "bulleted_list_item": return wrap("bulleted_list_item");
    case "numbered_list_item": return wrap("numbered_list_item");
    case "to_do": return wrap("to_do", { checked: !!b.checked });
    case "toggle": return wrap("toggle");
    case "quote": return wrap("quote");
    case "callout": return wrap("callout", b.emoji ? { icon: { emoji: b.emoji } } : {});
    case "code": return wrap("code", { language: b.language ?? "plain text" });
    case "divider": return { object: "block", type: "divider", divider: {} };
    case "image": return { object: "block", type: "image", image: { type: "external", external: { url: b.url ?? "" } } };
    case "column_list": return { object: "block", type: "column_list", column_list: { children: kids } };
    case "column": return { object: "block", type: "column", column: { children: kids } };
    case "table": {
      const rows = b.tableRows ?? [];
      const width = Math.max(1, ...rows.map((r) => r.length));
      const children = rows.map((r) => ({
        object: "block",
        type: "table_row",
        // Notion requires every row to have exactly `width` cells.
        table_row: { cells: Array.from({ length: width }, (_, i) => richOf(r[i])) },
      }));
      return { object: "block", type: "table", table: { table_width: width, has_column_header: false, has_row_header: false, children } };
    }
    case "equation": return { object: "block", type: "equation", equation: { expression: b.latex ?? "" } };
    case "bookmark": return { object: "block", type: "bookmark", bookmark: { url: b.url ?? "", caption: richOf(b.text) } };
    // child_page / child_database: created as separate entities by the tree
    // writer, not as inline blocks. Leave a labelled paragraph as a fallback.
    default: return wrap("paragraph");
  }
}

export function irBlocksToNotion(blocks: IRBlock[]): any[] {
  const out: any[] = [];
  for (const b of blocks) {
    // Notion rejects a column_list without >=2 non-empty columns. When that
    // happens, flatten the columns' content inline instead of erroring.
    if (b.type === "column_list") {
      const cols = (b.children ?? []).filter((c) => c.type === "column" && (c.children?.length ?? 0) > 0);
      if (cols.length >= 2) { out.push(irBlockToNotion({ ...b, children: cols })); continue; }
      for (const c of cols) out.push(...irBlocksToNotion(c.children ?? []));
      continue;
    }
    out.push(irBlockToNotion(b));
  }
  return out;
}
