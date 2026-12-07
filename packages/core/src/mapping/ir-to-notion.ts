import type { IRBlock, IRInline } from "../ir.ts";

/**
 * IR -> Notion API block objects (the Drime/other -> Notion direction).
 * Full coverage incl. columns, tables, equations and bookmarks.
 */

// Notion API limits: 2000 chars per text object, 100 rich-text items per block.
const MAX_TEXT = 2000;
const MAX_RICH = 100;

const NOTION_COLORS = new Set([
  "default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red",
  "gray_background", "brown_background", "orange_background", "yellow_background", "green_background",
  "blue_background", "purple_background", "pink_background", "red_background",
]);

export function richOf(text: IRInline[] | undefined): any[] {
  if (!text) return [];
  const out: any[] = [];
  for (const i of text) {
    const s = i.text ?? "";
    const href = i.href && /^(https?:|mailto:)/i.test(i.href) ? i.href : null;
    const annotations = {
      bold: !!i.bold, italic: !!i.italic, underline: !!i.underline,
      strikethrough: !!i.strikethrough, code: !!i.code,
      color: i.color && NOTION_COLORS.has(i.color) ? i.color : "default",
    };
    for (let k = 0; k < Math.max(s.length, 1); k += MAX_TEXT) {
      if (!s.length) break;
      out.push({ type: "text", text: { content: s.slice(k, k + MAX_TEXT), link: href ? { url: href } : null }, annotations });
    }
  }
  if (out.length <= MAX_RICH) return out;
  // Too many runs: merge the tail into plain text chunks so nothing is lost.
  const head = out.slice(0, MAX_RICH - 1);
  const rest = out.slice(MAX_RICH - 1).map((r) => r.text.content).join("");
  const tail: any[] = [];
  for (let k = 0; k < rest.length; k += MAX_TEXT) tail.push({ type: "text", text: { content: rest.slice(k, k + MAX_TEXT), link: null } });
  return [...head, ...tail].slice(0, MAX_RICH);
}

// Languages Notion's API accepts for code blocks (anything else -> "plain text").
const NOTION_LANGS = new Set<string>(["abap", "agda", "arduino", "assembly", "bash", "basic", "bnf", "c", "c#", "c++", "clojure", "coffeescript", "coq", "css", "dart", "dhall", "diff", "docker", "ebnf", "elixir", "elm", "erlang", "f#", "flow", "fortran", "gherkin", "glsl", "go", "graphql", "groovy", "haskell", "html", "idris", "java", "javascript", "json", "julia", "kotlin", "latex", "less", "lisp", "livescript", "llvm ir", "lua", "makefile", "markdown", "markup", "matlab", "mathematica", "mermaid", "nix", "notion formula", "objective-c", "ocaml", "pascal", "perl", "php", "plain text", "powershell", "prolog", "protobuf", "purescript", "python", "r", "racket", "reason", "ruby", "rust", "sass", "scala", "scheme", "scss", "shell", "smalltalk", "solidity", "sql", "swift", "toml", "typescript", "vb.net", "verilog", "vhdl", "visual basic", "webassembly", "xml", "yaml", "java/c/c++/c#"]);
const LANG_ALIAS: Record<string, string> = {
  js: "javascript", ts: "typescript", py: "python", sh: "shell", zsh: "shell", yml: "yaml",
  cpp: "c++", csharp: "c#", cs: "c#", rb: "ruby", md: "markdown", text: "plain text", plaintext: "plain text",
  "plain": "plain text", golang: "go", dockerfile: "docker", jsx: "javascript", tsx: "typescript",
  objc: "objective-c", kt: "kotlin", rs: "rust", ps1: "powershell",
};
export function notionLanguage(lang: string | undefined): string {
  const l = (lang ?? "").toLowerCase().trim();
  const v = LANG_ALIAS[l] ?? l;
  return NOTION_LANGS.has(v) ? v : "plain text";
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
    case "code": return wrap("code", { language: notionLanguage(b.language) });
    case "divider": return { object: "block", type: "divider", divider: {} };
    case "image":
      // Notion only accepts http(s) external images; fall back to a link paragraph.
      if (!b.url || !/^https?:\/\//i.test(b.url)) return wrap("paragraph");
      return { object: "block", type: "image", image: { type: "external", external: { url: b.url }, ...(b.caption ? { caption: richOf([{ text: b.caption }]) } : {}) } };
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
    case "bookmark":
      if (!b.url || !/^https?:\/\//i.test(b.url)) return wrap("paragraph");
      return { object: "block", type: "bookmark", bookmark: { url: b.url, caption: richOf(b.text) } };
    case "file": {
      // Notion accepts attachments by external url only (uploads need its
      // separate file-upload API). Non-http urls fall back to a named paragraph.
      const label = b.name || (b.text ?? []).map((i) => i.text).join("") || "file";
      if (!b.url || !/^https?:\/\//i.test(b.url)) return { object: "block", type: "paragraph", paragraph: { rich_text: richOf([{ text: label }]) } };
      const t = b.fileKind === "pdf" ? "pdf" : b.fileKind === "video" ? "video" : b.fileKind === "audio" ? "audio" : "file";
      return { object: "block", type: t, [t]: { type: "external", external: { url: b.url }, caption: richOf(b.text?.length ? b.text : (b.name ? [{ text: b.name }] : [])) } };
    }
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
