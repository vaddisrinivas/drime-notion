/**
 * Google Docs -> IR, from the HTML export (File -> Download -> Web page, a zip
 * with `<Doc>.html` + `images/`).
 *
 * Google Docs HTML is presentational: bold/italic/monospace live in generated
 * CSS classes (`.c1{font-weight:700}`), list nesting is encoded as flat
 * sibling lists with `lst-kix_<id>-<level>` classes, links are wrapped in
 * `https://www.google.com/url?q=...` redirects, and the document title is a
 * `p.title`. This module undoes all of that before the generic HTML mapping.
 */
import type { IRBlock, IRInline } from "../ir.ts";
import { parseHtml, findFirst, findAll, textContent, classes, styleMap, isEl, type HElement, type HNode } from "./html-dom.ts";
import { htmlToIR } from "./html.ts";

type ClassStyle = Partial<Omit<IRInline, "text">>;

/** `.cN{...}` rules from the export's <style> -> inline styles per class. */
export function gdocClassStyles(css: string): Map<string, ClassStyle> {
  const out = new Map<string, ClassStyle>();
  const re = /\.([\w-]+)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    // only simple ".cls{...}" selectors (skip ".lst-kix_x > li:before" etc.)
    const before = css.slice(Math.max(0, m.index - 1), m.index);
    if (before && !/[}\s]/.test(before)) continue;
    const decl: Record<string, string> = {};
    for (const part of m[2].split(";")) { const k = part.indexOf(":"); if (k > 0) decl[part.slice(0, k).trim().toLowerCase()] = part.slice(k + 1).trim().toLowerCase(); }
    const s: ClassStyle = {};
    const w = decl["font-weight"];
    if (w) s.bold = /bold|[6-9]00/.test(w);
    if (decl["font-style"]) s.italic = /italic/.test(decl["font-style"]);
    const deco = decl["text-decoration"];
    if (deco) { if (/underline/.test(deco)) s.underline = true; if (/line-through/.test(deco)) s.strikethrough = true; }
    if (decl["font-family"]) s.code = /courier|consolas|mono|menlo|source code/.test(decl["font-family"]);
    if (Object.keys(s).length) out.set(m[1], { ...(out.get(m[1]) ?? {}), ...s });
  }
  return out;
}

/** Checklist list classes: `.lst-kix_x-0>li:before{content:"\2610  "}` (☐) / ☑ / ☒. */
function gdocChecklists(css: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const re = /\.(lst-kix_[\w-]+)\s*>\s*li:before\s*\{[^}]*content:\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const c = m[2].replace(/\\([0-9a-f]{1,6})\s?/gi, (_x, h) => String.fromCodePoint(parseInt(h, 16)));
    if (/[☐]/.test(c)) out.set(m[1], false);
    else if (/[☑☒✓✔]/.test(c)) out.set(m[1], true);
  }
  return out;
}

/** Unwrap Google's redirect links. */
export function unwrapGoogleUrl(href: string): string {
  const m = /^https?:\/\/(?:www\.)?google\.com\/url\?(.*)$/i.exec(href);
  if (!m) return href;
  for (const kv of m[1].split("&")) { const [k, v] = kv.split("="); if (k === "q" && v) { try { return decodeURIComponent(v); } catch { return v; } } }
  return href;
}

const listLevel = (el: HElement): { id: string; level: number } | null => {
  for (const c of classes(el)) { const m = /^lst-kix_([\w]+)-(\d+)$/.exec(c); if (m) return { id: m[1], level: Number(m[2]) }; }
  return null;
};

/** Regroup Google's flat `ul.lst-kix_x-N` siblings into properly nested lists (in place). */
export function nestGdocLists(parent: HElement): void {
  const kids: HNode[] = [];
  let stack: { level: number; list: HElement }[] = [];
  for (const n of parent.children) {
    if (!isEl(n) || (n.tag !== "ul" && n.tag !== "ol") || !listLevel(n)) {
      stack = [];
      kids.push(n);
      if (isEl(n) && n.children.length) nestGdocLists(n);
      continue;
    }
    const { level } = listLevel(n)!;
    while (stack.length && stack[stack.length - 1].level > level) stack.pop();
    const top = stack[stack.length - 1];
    if (top && top.level === level && top.list.tag === n.tag) {
      top.list.children.push(...n.children);
      continue;
    }
    if (top && top.level < level) {
      const lastLi = [...top.list.children].reverse().find((c): c is HElement => isEl(c, "li"));
      if (lastLi) { lastLi.children.push(n); stack.push({ level, list: n }); continue; }
    }
    stack = stack.filter((s) => s.level < level);
    kids.push(n);
    stack.push({ level, list: n });
  }
  parent.children = kids;
}

/** Google Docs exported HTML -> { title, blocks }. */
export function gdocHtmlToIR(html: string): { title: string; blocks: IRBlock[] } {
  const dom = parseHtml(html);
  const css = findAll(dom, (e) => e.tag === "style").map(textContent).join("\n");
  const classStyle = gdocClassStyles(css);
  const checklists = gdocChecklists(css);
  const body = findFirst(dom, (e) => e.tag === "body") ?? dom;
  const titleEl = findFirst(body, (e) => e.tag === "p" && classes(e).includes("title"));
  const title = (titleEl ? textContent(titleEl) : textContent(findFirst(dom, (e) => e.tag === "title") ?? { type: "text", text: "" })).replace(/\s+/g, " ").trim();
  nestGdocLists(body);
  // mark checklist lists so the generic mapper emits to_do items
  for (const l of findAll(body, (e) => e.tag === "ul" || e.tag === "ol")) {
    const cls = classes(l).find((c) => checklists.has(c));
    if (cls) l.attrs.class = `${l.attrs.class ?? ""} checklist`;
    for (const li of l.children) if (isEl(li, "li") && li.attrs["aria-checked"] !== undefined) li.attrs["data-checked"] = li.attrs["aria-checked"];
  }
  let blocks = htmlToIR(body, {
    skip: (el) =>
      el === titleEl ||
      (el.tag === "hr" && /display:\s*none/.test(el.attrs.style ?? "")) ||
      (el.tag === "sup" && !!findFirst(el, (a) => a.tag === "a" && /^#cmnt/.test(a.attrs.href ?? ""))) ||
      (el.tag === "div" && !!findFirst(el, (a) => a.tag === "a" && /^cmnt\d/.test(a.attrs.id ?? ""))),
    inlineStyle: (el) => {
      const s: ClassStyle = {};
      for (const c of classes(el)) Object.assign(s, classStyle.get(c) ?? {});
      if (el.tag === "a") s.underline = false; // links are underlined by CSS; that is not content
      const st = styleMap(el);
      if (/display:\s*none/.test(el.attrs.style ?? "") || st.display === "none") return s;
      return s;
    },
    mapHref: (h) => unwrapGoogleUrl(h),
    block: (el) => (el.tag === "p" && classes(el).includes("subtitle") ? [{ type: "paragraph", text: [{ text: textContent(el).trim(), italic: true }] }] : undefined),
  });
  // underline from a span *inside* a link is still link styling
  const fixRuns = (rs?: IRInline[]) => { for (const r of rs ?? []) if (r.href && r.underline) delete r.underline; };
  const walk = (bs: IRBlock[]) => { for (const b of bs) { fixRuns(b.text); for (const row of b.tableRows ?? []) for (const c of row) fixRuns(c); if (b.children) walk(b.children); } };
  walk(blocks);
  blocks = mergeCodeParagraphs(blocks);
  return { title, blocks };
}

/** Consecutive paragraphs set entirely in a monospace font -> one code block. */
function mergeCodeParagraphs(blocks: IRBlock[]): IRBlock[] {
  const out: IRBlock[] = [];
  const allCode = (b: IRBlock) => b.type === "paragraph" && !!b.text?.length && b.text.every((r) => r.code && !r.href);
  for (const b of blocks) {
    if (b.children) b.children = mergeCodeParagraphs(b.children);
    const last = out[out.length - 1];
    if (allCode(b)) {
      const text = (b.text ?? []).map((r) => r.text).join("");
      if (last?.type === "code" && (last as any)._gdoc) { last.text![0].text += "\n" + text; continue; }
      const code: IRBlock = { type: "code", language: "text", text: [{ text }] };
      Object.defineProperty(code, "_gdoc", { value: true, enumerable: false });
      out.push(code);
      continue;
    }
    out.push(b);
  }
  return out;
}
