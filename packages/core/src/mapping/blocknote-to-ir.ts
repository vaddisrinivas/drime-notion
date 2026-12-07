import type { IRBlock, IRBlockType, IRInline } from "../ir.ts";
import { readableDate } from "../ir.ts";

/** BlockNote (Drime `content_json`) -> IR. Used when Drime is the source.
 *  Full coverage incl. columns, tables, equations, bookmarks, sub-pages,
 *  inline databases, attachments (file / video / audio / Drime fileLink) and
 *  Drime's inline mentions and dates, so the Drime -> Notion direction keeps
 *  its structure. */

export type BlockNoteReadOptions = {
  /** Drime app origin (e.g. https://app.drime.cloud) used to turn page
   *  mentions and Drime file entries into absolute links. */
  appOrigin?: string;
};

const TYPE_MAP: Record<string, IRBlockType> = {
  paragraph: "paragraph",
  heading: "heading",
  bulletListItem: "bulleted_list_item",
  numberedListItem: "numbered_list_item",
  checkListItem: "to_do",
  task: "to_do",
  toggleListItem: "toggle",
  quote: "quote",
  codeBlock: "code",
  divider: "divider",
  image: "image",
  callout: "callout",
};

export function inlineToIR(content: any[] | undefined, opts: BlockNoteReadOptions = {}): IRInline[] {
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
    if (it?.type === "link") (it.content ?? []).forEach((c: any) => emit(c, it.href));
    else if (it?.type === "mention") {
      // Drime inline mention: a page (noteId) or a person (userId).
      const p = it.props ?? {};
      const label = String(p.label ?? "");
      if (p.kind === "user" || (p.userId && !p.noteId)) {
        out.push({ text: label || "someone", mention: { type: "user", ...(p.userId ? { id: String(p.userId) } : {}), ...(label ? { name: label } : {}) } });
      } else if (p.noteId) {
        const href = opts.appOrigin ? `${opts.appOrigin}/dpages/${p.noteId}` : undefined;
        out.push({ text: label || "Untitled", mention: { type: "page", id: String(p.noteId) }, ...(href ? { href } : {}) });
      } else if (label) out.push({ text: label });
    } else if (it?.type === "date") {
      const p = it.props ?? {};
      if (p.date) out.push({ text: readableDate(String(p.date), p.endDate ? String(p.endDate) : undefined), mention: { type: "date", start: String(p.date), ...(p.endDate ? { end: String(p.endDate) } : {}) } });
    } else emit(it);
  }
  return out;
}

const mapKids = (b: any, opts: BlockNoteReadOptions): IRBlock[] | undefined =>
  Array.isArray(b.children) && b.children.length ? b.children.map((c: any) => blockNoteToIR(c, opts)) : undefined;

function captionRuns(p: any, opts: BlockNoteReadOptions): IRInline[] | undefined {
  if (typeof p?.caption !== "string" || !p.caption.startsWith("[")) return undefined;
  try {
    const arr = JSON.parse(p.caption);
    return Array.isArray(arr) ? inlineToIR(arr, opts) : undefined;
  } catch { return undefined; }
}

export function blockNoteToIR(b: any, opts: BlockNoteReadOptions = {}): IRBlock {
  const p = b?.props ?? {};
  switch (b?.type) {
    case "columnList": return { type: "column_list", children: (b.children ?? []).map((c: any) => blockNoteToIR(c, opts)) };
    case "column": return { type: "column", width: p.width, children: (b.children ?? []).map((c: any) => blockNoteToIR(c, opts)) };
    case "table": {
      const rows = b.content?.rows ?? [];
      const tableRows = rows.map((r: any) =>
        (r.cells ?? []).map((cell: any) => inlineToIR(Array.isArray(cell) ? cell : cell?.content, opts)));
      return { type: "table", tableRows };
    }
    case "math": return { type: "equation", latex: p.latex ?? "" };
    case "bookmark": {
      const runs = captionRuns(p, opts);
      return { type: "bookmark", url: p.url ?? "", text: runs ?? [{ text: p.title || p.url || "" }] };
    }
    case "embed": return { type: "bookmark", url: p.url ?? "", text: [{ text: p.url ?? "" }] };
    case "file": case "video": case "audio": case "pdf": {
      const fileKind = b.type === "file" ? ((/\.pdf(?:$|[?#])/i.test(p.url ?? "") || /\.pdf$/i.test(p.name ?? "")) ? "pdf" : "file") : b.type;
      return { type: "file", fileKind, url: p.url ?? "", ...(p.name ? { name: String(p.name) } : {}), ...(p.caption ? { text: [{ text: String(p.caption) }] } : {}) };
    }
    case "fileLink": {
      // Drime-native file card pointing at a Drime file entry.
      const url = p.entryId ? `${opts.appOrigin ?? ""}/api/v1/file-entries/${p.entryId}` : "";
      const ext = String(p.extension ?? "").toLowerCase();
      const mime = String(p.mime ?? "");
      const fileKind = ext === "pdf" || mime === "application/pdf" ? "pdf" : mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "file";
      return { type: "file", fileKind, url, ...(p.name ? { name: String(p.name) } : {}) };
    }
    case "imageGallery": {
      let imgs: any[] = [];
      try { imgs = JSON.parse(p.images ?? "[]"); } catch { imgs = []; }
      const children: IRBlock[] = (Array.isArray(imgs) ? imgs : []).filter((i) => i?.url).map((i) => ({ type: "image", url: i.url, caption: i.caption ?? "" }));
      return { type: "paragraph", text: [], ...(children.length ? { children } : {}) };
    }
    case "subPage": return { type: "child_page", sourceId: p.noteId, text: [{ text: p.title || "Sub-page" }] };
    case "inlineDatabase": return { type: "child_database", sourceId: p.databaseId, text: [{ text: "Database" }] };
  }
  const type = TYPE_MAP[b?.type] ?? "paragraph";
  const block: IRBlock = { type, text: inlineToIR(b?.content, opts) };
  if (type === "heading") block.level = p.level ?? 1;
  if (type === "to_do") block.checked = p.checked === true || p.checked === "true";
  if (type === "code") block.language = p.language ?? "text";
  if (type === "image") { block.url = p.url; block.caption = p.caption; }
  if (type === "callout" && p.emoji) block.emoji = p.emoji;
  const kids = mapKids(b, opts);
  if (kids) block.children = kids;
  return block;
}

export function blockNoteDocToIR(doc: any[], opts: BlockNoteReadOptions = {}): IRBlock[] {
  return (doc ?? []).map((b) => blockNoteToIR(b, opts));
}
