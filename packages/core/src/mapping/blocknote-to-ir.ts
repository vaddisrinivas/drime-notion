import type { IRBlock, IRBlockType, IRInline } from "../ir.ts";

/** BlockNote (Drime `content_json`) -> IR. Used when Drime is the source.
 *  Full coverage incl. columns, tables, equations, bookmarks, sub-pages and
 *  inline databases, so the Drime -> Notion direction keeps its structure. */

const TYPE_MAP: Record<string, IRBlockType> = {
  paragraph: "paragraph",
  heading: "heading",
  bulletListItem: "bulleted_list_item",
  numberedListItem: "numbered_list_item",
  checkListItem: "to_do",
  toggleListItem: "toggle",
  quote: "quote",
  codeBlock: "code",
  divider: "divider",
  image: "image",
  callout: "callout",
};

function inlineToIR(content: any[] | undefined): IRInline[] {
  if (!Array.isArray(content)) return [];
  const out: IRInline[] = [];
  const emit = (leaf: any, href?: string) => {
    const s = leaf.styles && !Array.isArray(leaf.styles) ? leaf.styles : {};
    out.push({
      text: leaf.text ?? "",
      bold: !!s.bold,
      italic: !!s.italic,
      underline: !!s.underline,
      strikethrough: !!s.strike,
      code: !!s.code,
      color: s.textColor,
      href,
    });
  };
  for (const it of content) {
    if (it.type === "link") (it.content ?? []).forEach((c: any) => emit(c, it.href));
    else emit(it);
  }
  return out;
}

const mapKids = (b: any): IRBlock[] | undefined =>
  Array.isArray(b.children) && b.children.length ? b.children.map(blockNoteToIR) : undefined;

export function blockNoteToIR(b: any): IRBlock {
  switch (b.type) {
    case "columnList": return { type: "column_list", children: (b.children ?? []).map(blockNoteToIR) };
    case "column": return { type: "column", width: b.props?.width, children: (b.children ?? []).map(blockNoteToIR) };
    case "table": {
      const rows = b.content?.rows ?? [];
      const tableRows = rows.map((r: any) =>
        (r.cells ?? []).map((cell: any) => inlineToIR(Array.isArray(cell) ? cell : cell?.content)));
      return { type: "table", tableRows };
    }
    case "math": return { type: "equation", latex: b.props?.latex ?? "" };
    case "bookmark": return { type: "bookmark", url: b.props?.url ?? "", text: [{ text: b.props?.title || b.props?.url || "" }] };
    case "subPage": return { type: "child_page", sourceId: b.props?.noteId, text: [{ text: "Sub-page" }] };
    case "inlineDatabase": return { type: "child_database", sourceId: b.props?.databaseId, text: [{ text: "Database" }] };
  }
  const type = TYPE_MAP[b.type] ?? "paragraph";
  const block: IRBlock = { type, text: inlineToIR(b.content) };
  if (type === "heading") block.level = b.props?.level ?? 1;
  if (type === "to_do") block.checked = !!b.props?.checked;
  if (type === "code") block.language = b.props?.language ?? "text";
  if (type === "image") { block.url = b.props?.url; block.caption = b.props?.caption; }
  if (type === "callout" && b.props?.emoji) block.emoji = b.props.emoji;
  const kids = mapKids(b);
  if (kids) block.children = kids;
  return block;
}

export function blockNoteDocToIR(doc: any[]): IRBlock[] {
  return (doc ?? []).map(blockNoteToIR);
}
