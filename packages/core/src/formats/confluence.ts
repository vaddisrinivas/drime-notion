/**
 * Confluence -> IR.
 *
 * Handles both shapes Confluence produces:
 *  - the HTML space export (Space tools -> Export -> HTML): `index.html` with an
 *    "Available Pages" tree, one `Title_<id>.html` per page, `attachments/<pageId>/<fileId>.ext`;
 *    page bodies live in `#main-content` with macro markup (info/note/warning
 *    panels, code panels, expand, task lists, embedded images);
 *  - storage format XHTML (`<ac:structured-macro>`, `<ac:image><ri:attachment>`,
 *    `<ac:link><ri:page>`, `<ac:task-list>`), e.g. from the REST API.
 * Relative page links / attachment paths are left as written; the tree builder
 * (`buildConfluenceTree`) turns them into `doc:` / `asset:` references.
 */
import type { IRBlock, IRInline } from "../ir.ts";
import { parseHtml, findFirst, findAll, textContent, hasClass, isEl, type HElement } from "./html-dom.ts";
import { htmlToIR, type HtmlContext, type HtmlToIROptions } from "./html.ts";
import { DOC_REF, ASSET_REF, mapBlockRefs, normPath, dirOf, baseOf, joinPath, safeDecode, mimeOf, type DocNode, type DocTree } from "./tree.ts";

const PANEL_EMOJI: Record<string, string> = { information: "ℹ️", info: "ℹ️", note: "📝", warning: "⚠️", tip: "💡", success: "✅", error: "❌", panel: "📌" };

function macroCallout(kind: string, body: IRBlock[], title?: IRInline[]): IRBlock[] {
  const emoji = PANEL_EMOJI[kind] ?? "📌";
  if (title?.length) return [{ type: "callout", emoji, text: title, ...(body.length ? { children: body } : {}) }];
  const [first, ...rest] = body;
  if (first?.type === "paragraph") return [{ type: "callout", emoji, text: first.text ?? [], ...(rest.length ? { children: rest } : {}) }];
  return [{ type: "callout", emoji, text: [], ...(body.length ? { children: body } : {}) }];
}

const childEl = (el: HElement, tag: string) => el.children.find((c): c is HElement => isEl(c, tag));
const param = (el: HElement, name: string) => {
  const p = el.children.find((c): c is HElement => isEl(c, "ac:parameter") && c.attrs["ac:name"] === name);
  return p ? textContent(p).trim() : undefined;
};

export const confluenceHtmlOptions: HtmlToIROptions = {
  skip: (el) =>
    hasClass(el, /^(expand-control-icon|confluence-information-macro-icon|aui-icon)$/) || el.attrs.id === "breadcrumb-section" ||
    hasClass(el, "page-metadata") || hasClass(el, "pageSection") || el.attrs.id === "footer" || el.tag === "ac:parameter",
  block: (el: HElement, cx: HtmlContext): IRBlock[] | undefined => {
    // --- HTML export macros ---
    const im = /confluence-information-macro-(\w+)/.exec(el.attrs.class ?? "");
    if (im && hasClass(el, "confluence-information-macro")) {
      const body = findFirst(el, (e) => hasClass(e, "confluence-information-macro-body")) ?? el;
      const title = findFirst(el, (e) => hasClass(e, "title"));
      return macroCallout(im[1], cx.blocks(body.children), title ? cx.inlineRuns(title) : undefined);
    }
    if (hasClass(el, "code") && hasClass(el, "panel")) {
      const pre = findFirst(el, (e) => e.tag === "pre");
      if (!pre) return [];
      const lang = /brush:\s*([\w#+-]+)/.exec(pre.attrs["data-syntaxhighlighter-params"] ?? "")?.[1] ?? "text";
      const title = findFirst(el, (e) => hasClass(e, "codeHeader"));
      const code: IRBlock = { type: "code", language: lang, text: [{ text: textContent(pre).replace(/^\n/, "").replace(/\n$/, "") }] };
      return title ? [{ type: "paragraph", text: [{ text: textContent(title).trim(), bold: true }] }, code] : [code];
    }
    if (hasClass(el, "panel") && !hasClass(el, "code")) {
      const header = findFirst(el, (e) => hasClass(e, "panelHeader"));
      const content = findFirst(el, (e) => hasClass(e, "panelContent")) ?? el;
      return macroCallout("panel", cx.blocks(content.children), header ? cx.inlineRuns(header) : undefined);
    }
    if (hasClass(el, "expand-container")) {
      const label = findFirst(el, (e) => hasClass(e, "expand-control-text"));
      const content = findFirst(el, (e) => hasClass(e, "expand-content"));
      const children = content ? cx.blocks(content.children) : [];
      return [{ type: "toggle", text: label ? cx.inlineRuns(label) : [{ text: "Details" }], ...(children.length ? { children } : {}) }];
    }
    if (hasClass(el, "table-wrap")) return cx.blocks(el.children);
    // --- storage format ---
    if (el.tag === "ac:structured-macro" || el.tag === "ac:macro") {
      const name = (el.attrs["ac:name"] ?? "").toLowerCase();
      const rich = childEl(el, "ac:rich-text-body");
      const plain = childEl(el, "ac:plain-text-body");
      if (name === "code" || name === "noformat") {
        return [{ type: "code", language: param(el, "language") ?? "text", text: [{ text: plain ? textContent(plain).replace(/^\n/, "").replace(/\n$/, "") : "" }] }];
      }
      if (["info", "note", "warning", "tip", "panel", "success", "error"].includes(name)) {
        const t = param(el, "title");
        return macroCallout(name, rich ? cx.blocks(rich.children) : [], t ? [{ text: t, bold: true }] : undefined);
      }
      if (name === "expand") {
        const children = rich ? cx.blocks(rich.children) : [];
        return [{ type: "toggle", text: [{ text: param(el, "title") ?? "Details" }], ...(children.length ? { children } : {}) }];
      }
      if (name === "mathblock" || name === "latex" || name === "mathjax-block") {
        return [{ type: "equation", latex: plain ? textContent(plain).trim() : param(el, "body") ?? "" }];
      }
      if (name === "toc" || name === "children" || name === "pagetree" || name === "recently-updated") return [];
      if (rich) return cx.blocks(rich.children);
      return [];
    }
    if (el.tag === "ac:layout" || el.tag === "ac:layout-section") return cx.blocks(el.children);
    if (el.tag === "ac:layout-cell") return cx.blocks(el.children);
    if (el.tag === "ac:task-list") {
      return findAll(el, (e) => e.tag === "ac:task").map((t) => {
        const st = findFirst(t, (e) => e.tag === "ac:task-status");
        const body = findFirst(t, (e) => e.tag === "ac:task-body");
        return { type: "to_do" as const, checked: !!st && textContent(st).trim() === "complete", text: body ? cx.inlineRuns(body) : [] };
      });
    }
    if (el.tag === "ac:image") {
      const att = findFirst(el, (e) => e.tag === "ri:attachment");
      const url = findFirst(el, (e) => e.tag === "ri:url");
      const src = att ? `attachments/${att.attrs["ri:filename"]}` : url?.attrs["ri:value"];
      return src ? [{ type: "image", url: src, ...(el.attrs["ac:alt"] ? { caption: el.attrs["ac:alt"] } : {}) }] : [];
    }
    return undefined;
  },
  inline: (el, style, cx) => {
    if (el.tag === "ac:link") {
      const page = findFirst(el, (e) => e.tag === "ri:page");
      const att = findFirst(el, (e) => e.tag === "ri:attachment");
      const body = findFirst(el, (e) => e.tag === "ac:plain-text-link-body" || e.tag === "ac:link-body");
      const text = body ? textContent(body) : page?.attrs["ri:content-title"] ?? att?.attrs["ri:filename"] ?? "";
      const href = page ? `confluence-page:${page.attrs["ri:content-title"]}` : att ? `attachments/${att.attrs["ri:filename"]}` : undefined;
      return text ? [{ text, ...style, ...(href ? { href } : {}) }] : [];
    }
    if (el.tag === "ac:emoticon") return [{ text: el.attrs["ac:emoji-fallback"] ?? "🙂", ...style }];
    if (el.tag === "ac:image") { const b = confluenceHtmlOptions.block!(el, cx); return (b ?? []).map((block) => ({ block })); }
    if (el.tag === "ac:structured-macro" && el.attrs["ac:name"] === "status") return [{ text: param(el, "title") ?? "", ...style, code: true }];
    if (el.tag === "time" && el.attrs.datetime) return [{ text: el.attrs.datetime, ...style }];
    if (hasClass(el, "status-macro")) return [{ text: textContent(el).trim(), ...style, code: true }];
    if (el.tag === "img" && hasClass(el, "emoticon")) return [{ text: el.attrs.alt || el.attrs["data-emoji-fallback"] || "", ...style }];
    return undefined;
  },
  mapSrc: (src, el) => el.attrs["data-image-src"] ?? src,
};

/** One exported Confluence page (HTML export file or storage-format XHTML). */
export function confluencePageToIR(html: string): { title: string; blocks: IRBlock[]; breadcrumbs: string[] } {
  const dom = parseHtml(html);
  const crumbs = findFirst(dom, (e) => e.attrs.id === "breadcrumbs");
  const breadcrumbs = crumbs ? findAll(crumbs, (e) => e.tag === "li").map((li) => textContent(li).trim()) : [];
  const titleEl = findFirst(dom, (e) => e.attrs.id === "title-text") ?? findFirst(dom, (e) => e.tag === "title");
  let title = titleEl ? textContent(titleEl).replace(/\s+/g, " ").trim() : "";
  // "Space : Page" -> "Page"
  const sep = title.indexOf(" : ");
  if (sep > 0) title = title.slice(sep + 3).trim();
  const main = findFirst(dom, (e) => e.attrs.id === "main-content") ?? findFirst(dom, (e) => e.tag === "body") ?? dom;
  const blocks = htmlToIR(main.tag === "body" || main.tag === "#root" ? main : { ...main, tag: "div" }, confluenceHtmlOptions);
  return { title, blocks, breadcrumbs };
}

export type ConfluenceIndexEntry = { file: string; title: string; children: ConfluenceIndexEntry[] };

/** The page hierarchy from an HTML space export's index.html ("Available Pages"). */
export function confluenceSpaceIndex(indexHtml: string): { spaceTitle: string; pages: ConfluenceIndexEntry[] } {
  const dom = parseHtml(indexHtml);
  const titleEl = findFirst(dom, (e) => e.attrs.id === "title-text") ?? findFirst(dom, (e) => e.tag === "title");
  const spaceTitle = titleEl ? textContent(titleEl).replace(/\s+/g, " ").trim().replace(/^Space\s*:\s*/i, "") : "Confluence space";
  const sections = findAll(dom, (e) => hasClass(e, "pageSection"));
  const avail = sections.find((s) => /available pages/i.test(textContent(s))) ?? dom;
  const list = findFirst(avail, (e) => e.tag === "ul");
  const walk = (ul: HElement): ConfluenceIndexEntry[] =>
    ul.children.filter((c): c is HElement => isEl(c, "li")).map((li) => {
      const a = findFirst(li, (e) => e.tag === "a");
      const sub = li.children.find((c): c is HElement => isEl(c, "ul"));
      return { file: a?.attrs.href ?? "", title: a ? textContent(a).trim() : "", children: sub ? walk(sub) : [] };
    }).filter((x) => x.file);
  return { spaceTitle, pages: list ? walk(list) : [] };
}

export type ConfluenceFile = { path: string; text?: string };

/** Build a DocTree from an unpacked HTML space export (or any set of Confluence
 *  .html pages). Page links -> `doc:`, attachments -> `asset:`. */
export function buildConfluenceTree(files: ConfluenceFile[], opts: { rootTitle?: string } = {}): DocTree {
  const warnings: string[] = [];
  const norm = files.map((f) => ({ ...f, path: normPath(f.path) }));
  const htmlFiles = norm.filter((f) => /\.html?$/i.test(f.path) && f.text !== undefined);
  const others = norm.filter((f) => !/\.html?$/i.test(f.path) && !/^(styles|images\/icons)\//.test(f.path));
  const index = htmlFiles.find((f) => /(^|\/)index\.html$/i.test(f.path));
  const baseDir = index ? dirOf(index.path) : "";
  const pageFiles = htmlFiles.filter((f) => f !== index);
  const byPath = new Map(pageFiles.map((f) => [f.path.toLowerCase(), f] as const));
  const parsed = new Map(pageFiles.map((f) => [f.path, confluencePageToIR(f.text!)] as const));
  const byTitle = new Map([...parsed].map(([p, v]) => [v.title.toLowerCase(), p] as const));
  const otherByLower = new Map(others.map((f) => [f.path.toLowerCase(), f.path] as const));
  const assets: DocTree["assets"] = {};

  const resolve = (pagePath: string, blocks: IRBlock[]) => {
    const fromDir = dirOf(pagePath);
    mapBlockRefs(blocks, {
      href: (h) => {
        if (h.startsWith("confluence-page:")) {
          const p = byTitle.get(h.slice(16).toLowerCase());
          return p ? DOC_REF + p : "";
        }
        if (/^[a-z][\w+.-]*:/i.test(h) || h.startsWith("#")) return undefined;
        const target = joinPath(fromDir, safeDecode(h.split(/[?#]/)[0]));
        if (byPath.has(target.toLowerCase())) return DOC_REF + byPath.get(target.toLowerCase())!.path;
        const a = otherByLower.get(target.toLowerCase());
        if (a) { assets[a] ??= { name: baseOf(a), path: a, mime: mimeOf(a) }; return ASSET_REF + a; }
        warnings.push(`${pagePath}: unresolved link "${h}"`);
        return "";
      },
      image: (u) => {
        if (/^(https?|data):/i.test(u)) return undefined;
        let target = joinPath(fromDir, safeDecode(u.split("?")[0]));
        let a = otherByLower.get(target.toLowerCase());
        if (!a && u.startsWith("attachments/") && !u.slice(12).includes("/")) {
          // storage format names only the file: look under this page's attachment folder
          const name = baseOf(u).toLowerCase();
          a = others.find((f) => baseOf(f.path).toLowerCase() === name)?.path;
          target = a ?? target;
        }
        if (!a) { warnings.push(`${pagePath}: missing image "${u}"`); return ""; }
        assets[a] ??= { name: baseOf(a), path: a, mime: mimeOf(a) };
        return ASSET_REF + a;
      },
    });
  };

  const seen = new Set<string>();
  const nodeFor = (path: string, fallbackTitle?: string): DocNode | undefined => {
    const p = parsed.get(path);
    if (!p || seen.has(path)) return undefined;
    seen.add(path);
    resolve(path, p.blocks);
    return { key: path, page: { title: p.title || fallbackTitle || baseOf(path).replace(/_\d+\.html?$/i, "").replace(/-/g, " "), blocks: p.blocks, sourceId: path }, children: [] };
  };

  let roots: DocNode[] = [];
  let spaceTitle = opts.rootTitle;
  if (index) {
    const idx = confluenceSpaceIndex(index.text!);
    spaceTitle = idx.spaceTitle || spaceTitle;
    const build = (entries: ConfluenceIndexEntry[]): DocNode[] => entries.flatMap((e) => {
      const node = nodeFor(joinPath(baseDir, safeDecode(e.file)), e.title);
      if (!node) { warnings.push(`index lists missing page ${e.file}`); return []; }
      node.children = build(e.children);
      return [node];
    });
    roots = build(idx.pages);
  }
  // pages not reachable from the index (or no index at all): nest by breadcrumbs when possible
  const leftovers = pageFiles.filter((f) => !seen.has(f.path));
  const nodesByTitle = new Map<string, DocNode>();
  const collect = (ns: DocNode[]) => { for (const n of ns) { nodesByTitle.set(n.page.title.toLowerCase(), n); collect(n.children); } };
  collect(roots);
  const pending: { node: DocNode; parentTitle?: string }[] = [];
  for (const f of leftovers.sort((a, b) => (parsed.get(a.path)!.breadcrumbs.length - parsed.get(b.path)!.breadcrumbs.length) || a.path.localeCompare(b.path))) {
    const node = nodeFor(f.path);
    if (!node) continue;
    const crumbs = parsed.get(f.path)!.breadcrumbs;
    pending.push({ node, parentTitle: crumbs.length > 1 ? crumbs[crumbs.length - 1] : undefined });
    nodesByTitle.set(node.page.title.toLowerCase(), node);
  }
  for (const { node, parentTitle } of pending) {
    const parent = parentTitle ? nodesByTitle.get(parentTitle.toLowerCase()) : undefined;
    if (parent && parent !== node) parent.children.push(node); else roots.push(node);
  }
  if (roots.length > 1 || index) {
    roots = [{ key: "/", page: { title: spaceTitle ?? "Confluence space", blocks: [], sourceId: "/" }, children: roots }];
  }
  return { roots, assets, warnings };
}
