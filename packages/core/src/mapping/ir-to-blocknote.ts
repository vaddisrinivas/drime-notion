import { uuid } from "../uuid.ts";
import type { IRBlock, IRInline, IRPage } from "../ir.ts";

/**
 * IR -> BlockNote (the document format Drime Pages store in `content`).
 * Verified against the live Drime API: all of these block types and the
 * inline styles below round-trip successfully.
 */

type BNStyles = Record<string, unknown>;
type BNInline =
  | { type: "text"; text: string; styles: BNStyles }
  | { type: "link"; href: string; content: { type: "text"; text: string; styles: BNStyles }[] };

type BNBlock = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content: BNInline[] | undefined;
  children: BNBlock[];
};

function stylesOf(i: IRInline): BNStyles {
  const s: BNStyles = {};
  if (i.bold) s.bold = true;
  if (i.italic) s.italic = true;
  if (i.underline) s.underline = true;
  if (i.strikethrough) s.strike = true;
  if (i.code) s.code = true;
  if (i.color && i.color !== "default") s.textColor = i.color;
  return s;
}

function inline(text: IRInline[] | undefined): BNInline[] {
  if (!text) return [];
  return text.map((i) => {
    const leaf = { type: "text" as const, text: i.text, styles: stylesOf(i) };
    if (i.href) return { type: "link", href: i.href, content: [leaf] };
    return leaf;
  });
}

const BASE_PROPS = {
  backgroundColor: "default",
  textColor: "default",
  textAlignment: "left",
};

function mapType(b: IRBlock): { type: string; props: Record<string, unknown> } {
  switch (b.type) {
    case "heading":
      return { type: "heading", props: { ...BASE_PROPS, level: Math.min(Math.max(b.level ?? 1, 1), 3), isToggleable: false } };
    case "bulleted_list_item":
      return { type: "bulletListItem", props: { ...BASE_PROPS } };
    case "numbered_list_item":
      return { type: "numberedListItem", props: { ...BASE_PROPS } };
    case "to_do":
      return { type: "checkListItem", props: { ...BASE_PROPS, checked: !!b.checked } };
    case "toggle":
      return { type: "toggleListItem", props: { ...BASE_PROPS } };
    case "quote":
      return { type: "quote", props: { ...BASE_PROPS } };
    case "code":
      return { type: "codeBlock", props: { language: b.language ?? "text" } };
    case "divider":
      return { type: "divider", props: {} };
    case "image":
      return { type: "image", props: { url: b.url ?? "", caption: b.caption ?? "", previewWidth: 512 } };
    case "callout":
      return { type: "callout", props: { ...BASE_PROPS, ...(b.emoji ? { emoji: b.emoji } : {}) } };
    case "paragraph":
    default:
      return { type: "paragraph", props: { ...BASE_PROPS } };
  }
}

export function blockToBlockNote(b: IRBlock): BNBlock {
  // Side-by-side columns (Drime renders columnList / column natively).
  if (b.type === "column_list") {
    return {
      id: uuid(),
      type: "columnList",
      props: {},
      content: undefined,
      children: (b.children ?? []).map(blockToBlockNote),
    };
  }
  if (b.type === "column") {
    return {
      id: uuid(),
      type: "column",
      props: { width: b.width && b.width > 0 ? b.width : 1 },
      content: undefined,
      children: (b.children ?? []).map(blockToBlockNote),
    };
  }
  // Simple (non-database) table -> native Drime table.
  if (b.type === "table" && b.tableRows) {
    const colCount = b.tableRows.reduce((m, r) => Math.max(m, r.length), 0);
    const cell = (runs: IRInline[] | undefined) => ({
      type: "tableCell",
      content: inline(runs),
      props: { colspan: 1, rowspan: 1, backgroundColor: "default", textColor: "default", textAlignment: "left" },
    });
    const rows = b.tableRows.map((r) => ({ cells: r.map(cell) }));
    return {
      id: uuid(),
      type: "table",
      props: { textColor: "default" },
      content: { type: "tableContent", columnWidths: Array(colCount).fill(null), rows } as any,
      children: [],
    };
  }
  // LaTeX equation -> Drime math block.
  if (b.type === "equation") {
    return { id: uuid(), type: "math", props: { latex: b.latex ?? "" }, content: undefined, children: [] };
  }
  // Bookmark / embed / video / file link -> Drime bookmark card (Drime fetches
  // the preview from the URL when previewState is pending).
  if (b.type === "bookmark") {
    const title = b.text && b.text.length ? b.text.map((i) => i.text).join("") : (b.url ?? "");
    return {
      id: uuid(),
      type: "bookmark",
      props: { url: b.url ?? "", title, description: "", image: "", favicon: "", siteName: "", previewState: "pending" },
      content: undefined,
      children: [],
    };
  }
  // A migrated sub-page becomes a native Drime nested-page block.
  if (b.type === "child_page" && b.targetId) {
    return {
      id: uuid(),
      type: "subPage",
      props: { noteId: b.targetId },
      content: undefined,
      children: [],
    };
  }
  // A migrated inline database becomes a native Drime inlineDatabase block.
  if (b.type === "child_database") {
    if (b.targetDbId) {
      return {
        id: uuid(),
        type: "inlineDatabase",
        props: { databaseId: b.targetDbId, defaultViewId: b.targetViewId ?? "", linked: false, kind: "" },
        content: undefined,
        children: [],
      };
    }
    return {
      id: uuid(),
      type: "callout",
      props: { ...BASE_PROPS },
      content: inline([{ text: `Database: ${b.database?.title ?? "(unresolved)"}` }]),
      children: [],
    };
  }
  // Unresolved sub-page (single-page import, no recursion): render as a link.
  if (b.type === "child_page") {
    return {
      id: uuid(),
      type: "paragraph",
      props: { ...BASE_PROPS },
      content: inline(b.text && b.text.length ? b.text : [{ text: "Untitled page" }]),
      children: [],
    };
  }
  const { type, props } = mapType(b);
  const hasContent = type !== "divider" && type !== "image";
  return {
    id: uuid(),
    type,
    props,
    content: hasContent ? inline(b.text) : undefined,
    children: (b.children ?? []).map(blockToBlockNote),
  };
}

export function pageToBlockNote(page: IRPage): BNBlock[] {
  return page.blocks.map(blockToBlockNote);
}
