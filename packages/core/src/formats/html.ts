/**
 * Generic HTML <-> IR.
 *
 * `htmlToIR` walks a tolerant DOM (./html-dom.ts) and maps semantic HTML to IR
 * blocks; it underpins the Confluence, Google Docs and Evernote importers,
 * which plug in through hooks (custom blocks, class-based inline styles, href /
 * src rewriting). `irToHtml` renders a standalone, styled HTML document.
 */
import type { IRBlock, IRInline, IRPage } from "../ir.ts";
import { parseHtml, isEl, textContent, styleMap, classes, escapeHtml, findFirst, type HElement, type HNode } from "./html-dom.ts";
import { mergeRuns } from "./markdown.ts";

type Style = Omit<IRInline, "text">;
/** An inline-context item: a text run, or a block that interrupts the line (an image). */
export type HSeg = IRInline | { block: IRBlock };

export type HtmlToIROptions = {
  /** Replace an element with blocks (return undefined to use the default). */
  block?: (el: HElement, cx: HtmlContext) => IRBlock[] | undefined;
  /** Replace an element in inline context (return undefined for default). */
  inline?: (el: HElement, style: Style, cx: HtmlContext) => HSeg[] | undefined;
  /** Extra inline style for an element (e.g. Google Docs class CSS). Return
   *  `false` values to switch a style off (`{ bold: false }`). */
  inlineStyle?: (el: HElement) => Partial<Style> | undefined;
  /** Rewrite link hrefs (return "" to drop the link, keep the text). */
  mapHref?: (href: string) => string | undefined;
  /** Rewrite image srcs. */
  mapSrc?: (src: string, el: HElement) => string | undefined;
  /** Element types to drop entirely (in addition to script/style/head ...). */
  skip?: (el: HElement) => boolean;
};

export type HtmlContext = {
  opts: HtmlToIROptions;
  /** Convert child nodes to blocks with an inherited inline style. */
  blocks: (nodes: HNode[], style?: Style) => IRBlock[];
  /** Convert an element's content to inline runs. */
  inlineRuns: (el: HElement, style?: Style) => IRInline[];
};

const SKIP = new Set(["script", "style", "head", "title", "meta", "link", "noscript", "template", "svg", "button", "select", "option", "map", "object", "canvas", "colgroup", "col"]);
const BLOCK = new Set(["address", "article", "aside", "blockquote", "body", "center", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "html", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "iframe", "video", "audio", "#root"]);

const isBlockEl = (el: HElement) => BLOCK.has(el.tag);
const hasBlockDescendant = (el: HElement) => !!findFirst(el, (e) => e !== el && isBlockEl(e));

function styleFromElement(el: HElement, opts: HtmlToIROptions): Partial<Style> {
  const s: Partial<Style> = {};
  switch (el.tag) {
    case "b": case "strong": s.bold = true; break;
    case "i": case "em": case "cite": case "dfn": case "var": s.italic = true; break;
    case "u": case "ins": s.underline = true; break;
    case "s": case "strike": case "del": s.strikethrough = true; break;
    case "code": case "kbd": case "samp": case "tt": s.code = true; break;
    case "mark": s.color = "yellow_background"; break;
  }
  const st = styleMap(el);
  if (st["font-weight"]) {
    const w = st["font-weight"];
    if (/bold|bolder|[6-9]00/.test(w)) s.bold = true;
    else if (/normal|lighter|[1-4]00/.test(w)) s.bold = false;
  }
  if (st["font-style"]) s.italic = /italic|oblique/.test(st["font-style"]);
  const deco = st["text-decoration"] ?? st["text-decoration-line"];
  if (deco) { if (/underline/.test(deco)) s.underline = true; if (/line-through/.test(deco)) s.strikethrough = true; }
  if (st["font-family"] && /mono|courier|consolas|menlo|source code/.test(st["font-family"])) s.code = true;
  const extra = opts.inlineStyle?.(el);
  if (extra) Object.assign(s, extra);
  return s;
}

function applyStyle(base: Style, add: Partial<Style>): Style {
  const out: Style = { ...base };
  for (const [k, v] of Object.entries(add)) {
    if (v === false || v === undefined) delete (out as any)[k];
    else (out as any)[k] = v;
  }
  return out;
}

/** Finish a line of runs: whitespace collapse across runs, trim the edges. */
export function finishRuns(segs: IRInline[]): IRInline[] {
  const runs = mergeRuns(segs.map((r) => ({ ...r })));
  for (let k = 0; k < runs.length; k++) {
    const prev = runs[k - 1];
    // a run starting with a space after a run ending with space/newline: drop it
    if (prev && /[ \n]$/.test(prev.text) && !runs[k].code) runs[k].text = runs[k].text.replace(/^ +/, "");
    runs[k].text = runs[k].text.replace(/ *\n */g, "\n");
  }
  let out = runs.filter((r) => r.text);
  if (out.length) {
    out[0].text = out[0].text.replace(/^[ \n]+/, "");
    out[out.length - 1].text = out[out.length - 1].text.replace(/[ \n]+$/, "");
    out = out.filter((r) => r.text);
  }
  return mergeRuns(out.map((r) => ({ ...r, text: r.text.replace(/ /g, " ") })));
}

function codeLanguage(pre: HElement): string {
  const code = pre.children.find((c): c is HElement => isEl(c, "code"));
  const cands = [...classes(pre), ...(code ? classes(code) : [])];
  for (const c of cands) { const m = /^(?:language|lang|brush)-(.+)$/.exec(c); if (m) return m[1]; }
  const attr = pre.attrs["data-language"] ?? pre.attrs["data-lang"] ?? pre.attrs.lang ?? code?.attrs["data-language"];
  if (attr) return attr;
  const brush = /brush:\s*([\w#+-]+)/.exec(pre.attrs["data-syntaxhighlighter-params"] ?? pre.attrs.class ?? "");
  return brush ? brush[1] : "text";
}

export function htmlToIR(input: string | HElement, opts: HtmlToIROptions = {}): IRBlock[] {
  const root = typeof input === "string" ? parseHtml(input) : input;
  const cx: HtmlContext = {
    opts,
    blocks: (nodes, style = {}) => convertNodes(nodes, style),
    inlineRuns: (el, style = {}) => finishRuns(inlineSegs(el, style).filter((s): s is IRInline => !("block" in s))),
  };

  function imageBlock(el: HElement): IRBlock | null {
    const raw = el.attrs.src ?? el.attrs["data-src"] ?? "";
    if (!raw) return null;
    const url = opts.mapSrc ? opts.mapSrc(raw, el) ?? raw : raw;
    if (!url) return null;
    const cap = el.attrs.alt || el.attrs.title || "";
    return { type: "image", url, ...(cap ? { caption: cap } : {}) };
  }

  function inlineSegs(el: HElement, style: Style): HSeg[] {
    const out: HSeg[] = [];
    for (const n of el.children) out.push(...inlineNode(n, style));
    return out;
  }

  function inlineNode(n: HNode, style: Style): HSeg[] {
    if (n.type === "text") {
      const t = n.text.replace(/[ \t\r\n\f]+/g, " ");
      return t ? [{ text: t, ...style }] : [];
    }
    const el = n;
    if (SKIP.has(el.tag) || opts.skip?.(el) || /\bpage-(title|icon|cover)\b/.test(el.attrs.class ?? "")) return [];
    const custom = opts.inline?.(el, style, cx);
    if (custom) return custom;
    if (el.tag === "br") return [{ text: "\n", ...style }];
    if (el.tag === "img") { const b = imageBlock(el); return b ? [{ block: b }] : []; }
    if (el.tag === "input") return [];
    if (el.tag === "a" && /\bbookmark\b/.test(el.attrs.class ?? "") && el.attrs.href) {
      const small = findFirst(el, (e) => e.tag === "small");
      const t = el.children.filter((c) => c !== small).map(textContent).join("").trim();
      return [{ block: { type: "bookmark", url: el.attrs.href, text: [{ text: t || el.attrs.href }] } }];
    }
    let st = applyStyle(style, styleFromElement(el, opts));
    if (el.tag === "a") {
      const raw = el.attrs.href ?? "";
      const href = raw && !raw.startsWith("#") && !/^javascript:/i.test(raw) ? (opts.mapHref ? opts.mapHref(raw) ?? raw : raw) : "";
      if (href) st = { ...st, href };
    }
    return inlineSegs(el, st);
  }

  function listItems(list: HElement, style: Style): IRBlock[] {
    const ordered = list.tag === "ol";
    const out: IRBlock[] = [];
    const taskList = /task-list|contains-task-list|inline-task-list|checklist/.test(list.attrs.class ?? "") || list.attrs["data-type"] === "taskList";
    for (const c of list.children) {
      if (c.type === "text") { if (c.text.trim()) out.push({ type: ordered ? "numbered_list_item" : "bulleted_list_item", text: finishRuns([{ text: c.text }]) }); continue; }
      if (c.tag === "ul" || c.tag === "ol") {
        // malformed nesting (<ul><li/><ul>..</ul></ul>): attach to the previous item
        const kids = listItems(c, style);
        const prev = out[out.length - 1];
        if (prev) prev.children = [...(prev.children ?? []), ...kids]; else out.push(...kids);
        continue;
      }
      if (c.tag !== "li") { out.push(...convertNodes([c], style)); continue; }
      const custom = opts.block?.(c, cx);
      if (custom) { out.push(...custom); continue; }
      const box = findFirst(c, (e) => e.tag === "input" && (e.attrs.type ?? "").toLowerCase() === "checkbox");
      const cls = c.attrs.class ?? "";
      const isTask = !!box || taskList || c.attrs["data-checked"] !== undefined || /task-list-item|\bchecked\b/.test(cls);
      const checked = box ? "checked" in box.attrs : c.attrs["data-checked"] === "true" || /\bchecked\b/.test(cls);
      const inner = convertNodes(c.children, style);
      let text: IRInline[] = []; let children = inner;
      if (inner[0]?.type === "paragraph") { text = inner[0].text ?? []; children = inner.slice(1); }
      out.push({
        type: isTask ? "to_do" : ordered ? "numbered_list_item" : "bulleted_list_item",
        ...(isTask ? { checked } : {}),
        text,
        ...(children.length ? { children } : {}),
      });
    }
    return out;
  }

  function tableBlock(t: HElement): IRBlock {
    const rows: IRInline[][][] = [];
    const walk = (e: HElement) => {
      for (const c of e.children) {
        if (!isEl(c)) continue;
        if (c.tag === "tr") {
          const cells = c.children.filter((x): x is HElement => isEl(x) && (x.tag === "td" || x.tag === "th"));
          rows.push(cells.map((cell) => {
            const bs = convertNodes(cell.children, cell.tag === "th" ? { bold: true } : {});
            const runs: IRInline[] = [];
            bs.forEach((b, k) => {
              if (k) runs.push({ text: "\n" });
              if (b.type === "image") runs.push({ text: b.caption || b.url || "" });
              else runs.push(...(b.text ?? []), ...(b.children ?? []).flatMap((x) => [{ text: "\n" }, ...(x.text ?? [])]));
            });
            return mergeRuns(runs);
          }));
        } else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") walk(c);
      }
    };
    walk(t);
    const width = Math.max(0, ...rows.map((r) => r.length));
    for (const r of rows) while (r.length < width) r.push([]);
    return { type: "table", tableRows: rows };
  }

  function convertElement(el: HElement, style: Style): IRBlock[] {
    if (SKIP.has(el.tag) || opts.skip?.(el)) return [];
    if (/\bpage-(title|icon|cover)\b/.test(el.attrs.class ?? "")) return []; // our own / Notion export chrome
    const custom = opts.block?.(el, cx);
    if (custom) return custom;
    const st = applyStyle(style, styleFromElement(el, opts));
    // conventions shared by our own HTML export and Notion's HTML export
    const cls = el.attrs.class ?? "";
    if (/\bcallout\b/.test(cls) && (el.tag === "div" || el.tag === "figure" || el.tag === "aside")) {
      const iconEl = findFirst(el, (e) => /\b(callout-icon|icon)\b/.test(e.attrs.class ?? ""));
      const emoji = iconEl ? textContent(iconEl).trim() : "";
      const bodyEl = findFirst(el, (e) => /\bcallout-body\b/.test(e.attrs.class ?? "")) ;
      const inner = convertNodes((bodyEl ?? el).children.filter((c) => c !== iconEl && !(isEl(c) && iconEl && findFirst(c, (x) => x === iconEl))), st);
      const f = inner[0]?.type === "paragraph" ? { text: inner[0].text ?? [], rest: inner.slice(1) } : { text: [] as IRInline[], rest: inner };
      return [{ type: "callout", text: f.text, ...(emoji && emoji.length <= 8 ? { emoji } : {}), ...(f.rest.length ? { children: f.rest } : {}) }];
    }
    if (/\bequation\b/.test(cls) && el.tag === "div") return [{ type: "equation", latex: textContent(el).trim() }];
    switch (el.tag) {
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
        const text = cx.inlineRuns(el, st);
        const imgs = inlineSegs(el, st).filter((s): s is { block: IRBlock } => "block" in s).map((s) => s.block);
        return [...(text.length ? [{ type: "heading" as const, level: Math.min(Number(el.tag[1]), 3), text }] : []), ...imgs];
      }
      case "ul": case "ol": case "menu": case "dir": return listItems(el, st);
      case "blockquote": {
        const inner = convertNodes(el.children, st);
        if (inner[0]?.type === "paragraph") return [{ type: "quote", text: inner[0].text ?? [], ...(inner.length > 1 ? { children: inner.slice(1) } : {}) }];
        return inner.length ? [{ type: "quote", text: [], children: inner }] : [];
      }
      case "pre": {
        let t = textContent(el).replace(/\r\n?/g, "\n").replace(/ /g, " ");
        t = t.replace(/^\n/, "").replace(/\n$/, "");
        return [{ type: "code", language: codeLanguage(el), text: [{ text: t }] }];
      }
      case "hr": return [{ type: "divider" }];
      case "img": { const b = imageBlock(el); return b ? [b] : []; }
      case "figure": {
        const img = findFirst(el, (e) => e.tag === "img");
        const cap = findFirst(el, (e) => e.tag === "figcaption");
        if (img) {
          const b = imageBlock(img);
          if (b && cap) { const c = textContent(cap).trim(); if (c) b.caption = c; }
          return b ? [b] : [];
        }
        return convertNodes(el.children, st);
      }
      case "table": return [tableBlock(el)];
      case "details": {
        const summary = el.children.find((c): c is HElement => isEl(c, "summary"));
        const rest = el.children.filter((c) => c !== summary);
        const children = convertNodes(rest, st);
        return [{ type: "toggle", text: summary ? cx.inlineRuns(summary, st) : [], ...(children.length ? { children } : {}) }];
      }
      case "aside": {
        const inner = convertNodes(el.children, st);
        const f = inner[0]?.type === "paragraph" ? { text: inner[0].text ?? [], rest: inner.slice(1) } : { text: [] as IRInline[], rest: inner };
        return [{ type: "callout", text: f.text, ...(f.rest.length ? { children: f.rest } : {}) }];
      }
      case "iframe": case "video": case "audio": case "embed": {
        const src = el.attrs.src ?? findFirst(el, (e) => e.tag === "source")?.attrs.src;
        return src ? [{ type: "bookmark", url: src, text: [{ text: el.attrs.title || src }] }] : [];
      }
      case "dt": {
        const text = cx.inlineRuns(el, { ...st, bold: true });
        return text.length ? [{ type: "paragraph", text }] : [];
      }
      default:
        return convertNodes(el.children, st);
    }
  }

  function convertNodes(nodes: HNode[], style: Style): IRBlock[] {
    const blocks: IRBlock[] = [];
    let line: IRInline[] = [];
    const flush = () => {
      const runs = finishRuns(line);
      if (runs.length) blocks.push({ type: "paragraph", text: runs });
      line = [];
    };
    for (const n of nodes) {
      if (n.type === "element" && (isBlockEl(n) || (!SKIP.has(n.tag) && n.tag !== "a" && hasBlockDescendant(n)) || opts.block?.(n, cx) !== undefined)) {
        // custom handlers are consulted again inside convertElement (cheap, pure)
        flush();
        blocks.push(...convertElement(n, n.tag === "a" ? style : style));
        continue;
      }
      for (const seg of inlineNode(n, style)) {
        if ("block" in seg) { flush(); blocks.push(seg.block); }
        else line.push(seg);
      }
    }
    flush();
    return blocks;
  }

  // Prefer <body> when present.
  const body = findFirst(root, (e) => e.tag === "body") ?? root;
  return convertNodes(body.children, {});
}

/** Best-effort document title: <title>, an h1.page-title / #title-text, or the first h1. */
export function htmlDocumentTitle(input: string | HElement): string {
  const root = typeof input === "string" ? parseHtml(input) : input;
  const pick = (e?: HElement) => (e ? textContent(e).replace(/\s+/g, " ").trim() : "");
  return pick(findFirst(root, (e) => /\bpage-title\b/.test(e.attrs.class ?? "") || e.attrs.id === "title-text")) ||
    pick(findFirst(root, (e) => e.tag === "title")) || pick(findFirst(root, (e) => e.tag === "h1"));
}

// --- IR -> HTML -------------------------------------------------------------------

export type IrToHtmlOptions = {
  /** Rewrite an image url (e.g. to a data: URI or a local relative path). */
  mapImage?: (url: string) => string | undefined;
  /** Rewrite a link href (e.g. a Drime page link -> a sibling .html file). */
  mapLink?: (href: string) => string | undefined;
  /** Render a child_page block (default: a link when targetId/sourceId given). */
  childPage?: (b: IRBlock) => string | null;
  /** Extra CSS appended to the default stylesheet. */
  css?: string;
  /** Omit the <html> shell; return only the body markup. */
  fragment?: boolean;
  /** Generator label for the <meta name="generator"> tag. */
  generator?: string;
};

export const DEFAULT_CSS = `
:root { color-scheme: light; --fg:#1f2328; --muted:#59636e; --border:#d1d9e0; --bg-soft:#f6f8fa; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; color: var(--fg); }
main { max-width: 760px; margin: 0 auto; padding: 48px 24px; }
h1.page-title { font-size: 2.2em; margin: 0 0 .6em; }
.page-icon { display: block; font-size: 2.6em; line-height: 1; }
img.page-icon { width: 64px; height: 64px; object-fit: cover; }
.page-cover { width: 100%; max-height: 260px; object-fit: cover; display: block; }
h1, h2, h3 { line-height: 1.25; margin: 1.4em 0 .5em; }
p { margin: .5em 0; white-space: pre-wrap; }
ul, ol { padding-left: 1.6em; margin: .3em 0; }
li { white-space: pre-wrap; }
ul.todo { list-style: none; padding-left: .2em; }
ul.todo input { margin-right: .5em; }
blockquote { margin: .8em 0; padding: 0 1em; border-left: 3px solid var(--border); color: var(--muted); }
pre { background: var(--bg-soft); padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-size: 14px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; }
:not(pre) > code { background: var(--bg-soft); padding: .1em .35em; border-radius: 4px; }
hr { border: 0; border-top: 1px solid var(--border); margin: 1.6em 0; }
figure { margin: 1em 0; }
figure img { max-width: 100%; height: auto; border-radius: 4px; }
figcaption { color: var(--muted); font-size: .9em; margin-top: .3em; }
.callout { display: flex; gap: .7em; background: var(--bg-soft); border-radius: 6px; padding: 12px 14px; margin: .8em 0; }
.callout-icon { font-size: 1.2em; line-height: 1.4; }
.callout-body > :first-child { margin-top: 0; } .callout-body > :last-child { margin-bottom: 0; }
details { margin: .5em 0; } summary { cursor: pointer; }
table { border-collapse: collapse; margin: 1em 0; width: 100%; }
td, th { border: 1px solid var(--border); padding: 6px 10px; vertical-align: top; text-align: left; white-space: pre-wrap; }
.equation { font-family: "Latin Modern Math", "Cambria Math", serif; text-align: center; margin: 1em 0; white-space: pre-wrap; }
.bookmark { display: block; border: 1px solid var(--border); border-radius: 6px; padding: 10px 14px; margin: .8em 0; color: inherit; text-decoration: none; }
.bookmark small { display: block; color: var(--muted); }
.columns { display: flex; gap: 24px; } .column { flex: 1 1 0; min-width: 0; }
.child-page { display: block; margin: .3em 0; }
.u { text-decoration: underline; } .hl { background: #fff3a3; }
@media print { main { padding: 0; } a { color: inherit; } pre, table, figure, .callout { break-inside: avoid; } }
`;

const NOTION_FG: Record<string, string> = { gray: "#787774", brown: "#9f6b53", orange: "#d9730d", yellow: "#cb912f", green: "#448361", blue: "#337ea9", purple: "#9065b0", pink: "#c14c8a", red: "#d44c47" };
const NOTION_BG: Record<string, string> = { gray: "#f1f1ef", brown: "#f4eeee", orange: "#fbecdd", yellow: "#fbf3db", green: "#edf3ec", blue: "#e7f3f8", purple: "#f6f3f9", pink: "#faf1f5", red: "#fdebec" };

function inlineHtml(runs: IRInline[] | undefined, opts: IrToHtmlOptions): string {
  let out = "";
  for (const r of mergeRuns(runs ?? [])) {
    let h = escapeHtml(r.text).replace(/\n/g, "<br>");
    if (r.code) h = `<code>${h}</code>`;
    if (r.bold) h = `<strong>${h}</strong>`;
    if (r.italic) h = `<em>${h}</em>`;
    if (r.strikethrough) h = `<s>${h}</s>`;
    if (r.underline) h = `<u>${h}</u>`;
    if (r.color && r.color !== "default") {
      const bg = /_background$/.test(r.color);
      const name = r.color.replace(/_background$/, "");
      const css = bg ? `background:${NOTION_BG[name] ?? "#fff3a3"}` : `color:${NOTION_FG[name] ?? name}`;
      h = `<span style="${escapeHtml(css)}">${h}</span>`;
    }
    if (r.href) {
      const href = opts.mapLink ? opts.mapLink(r.href) ?? r.href : r.href;
      h = `<a href="${escapeHtml(href)}">${h}</a>`;
    }
    out += h;
  }
  return out;
}

const LIST_TAG: Record<string, string> = { bulleted_list_item: "ul", numbered_list_item: "ol", to_do: "ul" };

function blocksHtml(blocks: IRBlock[], opts: IrToHtmlOptions): string {
  const out: string[] = [];
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    const list = LIST_TAG[b.type];
    if (list) {
      // group consecutive items of the same kind into one list element
      const items: IRBlock[] = [];
      while (k < blocks.length && blocks[k].type === b.type) items.push(blocks[k++]);
      k--;
      const cls = b.type === "to_do" ? ` class="todo"` : "";
      out.push(`<${list}${cls}>${items.map((it) => {
        const box = it.type === "to_do" ? `<input type="checkbox" disabled${it.checked ? " checked" : ""}>` : "";
        const kids = it.children?.length ? blocksHtml(it.children, opts) : "";
        return `<li>${box}${inlineHtml(it.text, opts)}${kids}</li>`;
      }).join("")}</${list}>`);
      continue;
    }
    out.push(blockHtml(b, opts));
  }
  return out.filter(Boolean).join("\n");
}

function blockHtml(b: IRBlock, opts: IrToHtmlOptions): string {
  const kids = () => (b.children?.length ? blocksHtml(b.children, opts) : "");
  switch (b.type) {
    case "heading": { const l = Math.min(Math.max(b.level ?? 1, 1), 3); return `<h${l}>${inlineHtml(b.text, opts)}</h${l}>`; }
    case "paragraph": return `<p>${inlineHtml(b.text, opts)}</p>${kids()}`;
    case "quote": return `<blockquote><p>${inlineHtml(b.text, opts)}</p>${kids()}</blockquote>`;
    case "callout": return `<div class="callout">${b.emoji ? `<span class="callout-icon">${escapeHtml(b.emoji)}</span>` : ""}<div class="callout-body"><p>${inlineHtml(b.text, opts)}</p>${kids()}</div></div>`;
    case "toggle": return `<details><summary>${inlineHtml(b.text, opts)}</summary>${kids()}</details>`;
    case "code": {
      const t = (b.text ?? []).map((x) => x.text).join("");
      const lang = b.language && b.language !== "text" ? ` class="language-${escapeHtml(b.language.replace(/\s+/g, "-"))}"` : "";
      return `<pre><code${lang}>${escapeHtml(t)}</code></pre>`;
    }
    case "divider": return `<hr>`;
    case "image": {
      const src = b.url ? (opts.mapImage ? opts.mapImage(b.url) ?? b.url : b.url) : "";
      if (!src) return "";
      return `<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(b.caption ?? "")}">${b.caption ? `<figcaption>${escapeHtml(b.caption)}</figcaption>` : ""}</figure>`;
    }
    case "equation": return `<div class="equation">${escapeHtml(b.latex ?? "")}</div>`;
    case "table": {
      const rows = b.tableRows ?? [];
      return `<table>${rows.map((r, ri) => `<tr>${r.map((c) => (ri === 0 ? `<th>${inlineHtml(c, opts)}</th>` : `<td>${inlineHtml(c, opts)}</td>`)).join("")}</tr>`).join("")}</table>`;
    }
    case "bookmark": {
      const href = opts.mapLink ? opts.mapLink(b.url ?? "") ?? b.url ?? "" : b.url ?? "";
      const t = (b.text ?? []).map((x) => x.text).join("") || b.url || "";
      return `<a class="bookmark" href="${escapeHtml(href)}">${escapeHtml(t)}<small>${escapeHtml(b.url ?? "")}</small></a>`;
    }
    case "column_list": return `<div class="columns">${(b.children ?? []).map((c) => blockHtml(c, opts)).join("")}</div>`;
    case "column": return `<div class="column">${kids()}</div>`;
    case "child_page": {
      if (opts.childPage) return opts.childPage(b) ?? "";
      const t = (b.text ?? []).map((x) => x.text).join("") || "Untitled page";
      return `<p class="child-page">📄 ${escapeHtml(t)}</p>`;
    }
    case "child_database": {
      const db = b.database;
      if (!db) return `<p class="child-page">🗃 ${escapeHtml((b.text ?? []).map((x) => x.text).join("") || "Database")}</p>`;
      const props = db.properties.filter((p) => !p.isTitle);
      const head = [db.properties.find((p) => p.isTitle)?.name ?? "Name", ...props.map((p) => p.name)];
      const cell = (v: unknown) => escapeHtml(v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v));
      return `<h4>${escapeHtml(db.title)}</h4><table><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>${db.rows.map((r) => `<tr><td>${escapeHtml(r.title)}</td>${props.map((p) => `<td>${cell(r.cells[p.name])}</td>`).join("")}</tr>`).join("")}</table>`;
    }
    default: return `<p>${inlineHtml(b.text, opts)}</p>${kids()}`;
  }
}

/** IR blocks -> HTML fragment. */
export function irBlocksToHtml(blocks: IRBlock[], opts: IrToHtmlOptions = {}): string {
  return blocksHtml(blocks, opts);
}

/** IR page -> standalone HTML document (or fragment with `fragment: true`). */
export function irToHtml(page: IRPage, opts: IrToHtmlOptions = {}): string {
  const icon = page.icon
    ? /^https?:|^data:/i.test(page.icon)
      ? `<img class="page-icon" src="${escapeHtml(opts.mapImage ? opts.mapImage(page.icon) ?? page.icon : page.icon)}" alt="">`
      : `<span class="page-icon">${escapeHtml(page.icon)}</span>`
    : "";
  const cover = page.cover ? `<img class="page-cover" src="${escapeHtml(opts.mapImage ? opts.mapImage(page.cover) ?? page.cover : page.cover)}" alt="">` : "";
  const body = `${cover}<main>\n${icon}<h1 class="page-title">${escapeHtml(page.title || "Untitled")}</h1>\n${blocksHtml(page.blocks, opts)}\n</main>`;
  if (opts.fragment) return body;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="${escapeHtml(opts.generator ?? "drime-notion")}">
<title>${escapeHtml(page.title || "Untitled")}</title>
<style>${DEFAULT_CSS}${opts.css ?? ""}</style>
</head>
<body>
${body}
</body>
</html>
`;
}
