/**
 * Evernote ENEX -> IR.
 *
 * An .enex file is XML: `<en-export><note>` with `<title>`, `<created>`,
 * `<tag>`s, `<content>` (ENML — XHTML in a CDATA section) and `<resource>`s
 * (base64 `<data>`, `<mime>`, `<resource-attributes><file-name>`). ENML
 * references a resource with `<en-media hash="<md5 of bytes>">`; checkboxes are
 * `<en-todo checked>` (legacy) or `--en-todo` / `--en-checked` styled lists
 * (Evernote 10); code blocks are divs styled `-en-codeblock` / `--en-codeblock`.
 */
import type { IRBlock, IRInline } from "../ir.ts";
import { parseHtml, findAll, findFirst, textContent, isEl, type HElement } from "./html-dom.ts";
import { htmlToIR, type HSeg } from "./html.ts";
import { base64ToBytes, md5Hex } from "./bytes.ts";
import { ASSET_REF, extForMime, isImageName, type DocNode, type DocTree } from "./tree.ts";

export type EnexResource = { hash: string; mime: string; fileName: string; data: Uint8Array };
export type EnexNote = {
  title: string;
  created?: string;   // ISO
  updated?: string;   // ISO
  tags: string[];
  sourceUrl?: string;
  blocks: IRBlock[];  // en-media -> image blocks / links with `asset:<hash>`
  resources: EnexResource[];
};

/** 20231030T101500Z -> 2023-10-30T10:15:00Z */
export function enexDate(s: string | undefined): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec((s ?? "").trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : s?.trim() || undefined;
}

const childText = (el: HElement, tag: string) => { const c = el.children.find((x): x is HElement => isEl(x, tag)); return c ? textContent(c).trim() : undefined; };
const enStyle = (el: HElement, key: string) => new RegExp(`-?-en-${key}\\s*:\\s*true`, "i").test(el.attrs.style ?? "");

/** ENML (note body) -> IR. `media(hash)` says how to render an `<en-media>`. */
export function enmlToIR(enml: string, media: (hash: string, mime: string) => IRBlock | IRInline | null): IRBlock[] {
  const dom = parseHtml(enml);
  const note = findFirst(dom, (e) => e.tag === "en-note") ?? dom;
  return htmlToIR(note.tag === "en-note" ? { ...note, tag: "div" } : note, {
    skip: (el) => el.tag === "en-crypt",
    block: (el, cx) => {
      if (el.tag === "div" && enStyle(el, "codeblock")) {
        // each line is its own <div>; <br> marks empty lines
        const lines = el.children.some((c) => isEl(c)) ? el.children.map((c) => (isEl(c) ? textContent(c) : c.text)) : [textContent(el)];
        return [{ type: "code", language: "text", text: [{ text: lines.join("\n").replace(/ /g, " ").replace(/\n+$/, "") }] }];
      }
      if ((el.tag === "ul" || el.tag === "ol") && enStyle(el, "todo")) {
        return el.children.filter((c): c is HElement => isEl(c, "li")).map((li) => {
          const inner = cx.blocks(li.children);
          const first = inner[0]?.type === "paragraph" ? inner[0] : undefined;
          const rest = first ? inner.slice(1) : inner;
          return { type: "to_do" as const, checked: enStyle(li, "checked"), text: first?.text ?? [], ...(rest.length ? { children: rest } : {}) };
        });
      }
      // legacy: <div><en-todo checked="true"/>text</div>
      const firstEl = el.children.find((c) => !(c.type === "text" && !c.text.trim()));
      if ((el.tag === "div" || el.tag === "p" || el.tag === "li") && isEl(firstEl, "en-todo")) {
        const box = firstEl;
        const rest = { ...el, tag: "span", children: el.children.filter((c) => c !== box) };
        return [{ type: "to_do", checked: box.attrs.checked === "true", text: cx.inlineRuns(rest) }];
      }
      return undefined;
    },
    inline: (el, style): HSeg[] | undefined => {
      if (el.tag === "en-media") {
        const r = media(el.attrs.hash ?? "", el.attrs.type ?? "");
        if (!r) return [];
        return "type" in r ? [{ block: r }] : [{ ...style, ...r }];
      }
      if (el.tag === "en-todo") return [{ text: el.attrs.checked === "true" ? "☑ " : "☐ ", ...style }];
      return undefined;
    },
  });
}

/** Parse a whole .enex export. Asset keys are `enex:<md5>`. */
export function parseEnex(xml: string): EnexNote[] {
  const dom = parseHtml(xml, { xml: true });
  return findAll(dom, (e) => e.tag === "note").map((n) => {
    const resources: EnexResource[] = findAll(n, (e) => e.tag === "resource").map((r) => {
      const dataEl = r.children.find((c): c is HElement => isEl(c, "data"));
      const data = base64ToBytes(dataEl ? textContent(dataEl) : "");
      const mime = childText(r, "mime") ?? "application/octet-stream";
      const attrs = r.children.find((c): c is HElement => isEl(c, "resource-attributes"));
      const hash = md5Hex(data);
      const fileName = (attrs && childText(attrs, "file-name")) || `${hash}.${extForMime(mime)}`;
      return { hash, mime, fileName, data };
    });
    const byHash = new Map(resources.map((r) => [r.hash, r] as const));
    const contentEl = n.children.find((c): c is HElement => isEl(c, "content"));
    const blocks = enmlToIR(contentEl ? textContent(contentEl) : "", (hash, mime) => {
      const r = byHash.get(hash.toLowerCase());
      const name = r?.fileName ?? hash;
      if (/^image\//i.test(r?.mime ?? mime) || isImageName(name)) return { type: "image", url: ASSET_REF + "enex:" + hash.toLowerCase() };
      return { text: `📎 ${name}`, href: ASSET_REF + "enex:" + hash.toLowerCase() };
    });
    const attrs = n.children.find((c): c is HElement => isEl(c, "note-attributes"));
    return {
      title: childText(n, "title") || "Untitled note",
      created: enexDate(childText(n, "created")),
      updated: enexDate(childText(n, "updated")),
      tags: n.children.filter((c): c is HElement => isEl(c, "tag")).map((t) => textContent(t).trim()).filter(Boolean),
      sourceUrl: attrs ? childText(attrs, "source-url") : undefined,
      blocks,
      resources,
    };
  });
}

/** ENEX notes -> DocTree. One note stays a single page; several notes go
 *  under a notebook page titled `notebookTitle`. */
export function buildEnexTree(notes: EnexNote[], opts: { notebookTitle?: string; keyPrefix?: string } = {}): DocTree {
  const assets: DocTree["assets"] = {};
  const prefix = opts.keyPrefix ?? "";
  const nodes: DocNode[] = notes.map((n, i) => {
    for (const r of n.resources) assets["enex:" + r.hash] ??= { name: r.fileName, mime: r.mime, data: r.data };
    const blocks = n.blocks;
    if (n.sourceUrl) blocks.push({ type: "paragraph", text: [{ text: "Source: ", italic: true }, { text: n.sourceUrl, href: n.sourceUrl, italic: true }] });
    return {
      key: `${prefix}note-${i + 1}`,
      page: { title: n.title, blocks, sourceId: `${prefix}note-${i + 1}`, ...(n.updated ? { editedAt: n.updated } : {}) },
      children: [],
      ...(n.tags.length ? { tags: n.tags } : {}),
    };
  });
  const warnings: string[] = [];
  for (const n of notes) {
    const missing = new Set<string>();
    const walk = (bs: IRBlock[]) => { for (const b of bs) { if (b.url?.startsWith(ASSET_REF) && !assets[b.url.slice(ASSET_REF.length)]) missing.add(b.url); if (b.children) walk(b.children); } };
    walk(n.blocks);
    for (const m of missing) warnings.push(`${n.title}: en-media ${m.slice(ASSET_REF.length + 5)} has no matching resource`);
  }
  if (nodes.length === 1) return { roots: nodes, assets, warnings };
  return { roots: [{ key: `${prefix}/`, page: { title: opts.notebookTitle ?? "Evernote notebook", blocks: [], sourceId: `${prefix}/` }, children: nodes }], assets, warnings };
}
