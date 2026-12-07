/**
 * `export-files` back end: read a Drime / Notion page (tree), download its
 * images, and write Markdown / Obsidian / HTML / PDF.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import {
  pagesToVault, irToHtml, collectBlocks, safeFileName, joinPath, baseOf, extForMime, bytesToBase64, isImageName,
  type ExportNode, type IRPage, type IRBlock, type DrimeClient,
} from "../../../core/src/index.ts";

export type PageReader = {
  kind: "drime" | "notion";
  getPage(id: string): Promise<IRPage>;
  urlsOf(id: string, page: IRPage): string[];
  /** URL of a page by id (used to link sub-pages that are not exported). */
  pageUrl?(id: string): string;
};

/** Read a page and (with `recursive`) its sub-pages into an ExportNode tree. */
export async function readExportTree(reader: PageReader, rootId: string, opts: { recursive?: boolean; maxDepth?: number; log?: (s: string) => void } = {}): Promise<ExportNode> {
  const seen = new Set<string>();
  const visit = async (id: string, depth: number): Promise<ExportNode> => {
    seen.add(id.replace(/-/g, ""));
    const page = await reader.getPage(id);
    opts.log?.(`${"  ".repeat(depth)}• ${page.title}`);
    const node: ExportNode = { id, urls: reader.urlsOf(id, page), page, children: [] };
    if (!opts.recursive && reader.pageUrl) {
      // sub-pages stay where they are: link to them instead
      const relink = (bs: IRBlock[]) => bs.forEach((b, k) => {
        const cid = b.type === "child_page" ? b.targetId ?? b.sourceId : undefined;
        if (cid) bs[k] = { type: "paragraph", text: [{ text: `📄 ${(b.text ?? []).map((x) => x.text).join("") || "Sub-page"}`, href: reader.pageUrl!(cid) }] };
        else if (b.children) relink(b.children);
      });
      relink(page.blocks);
    }
    if (opts.recursive && depth < (opts.maxDepth ?? 10)) {
      for (const b of collectBlocks(page.blocks, "child_page")) {
        const cid = b.targetId ?? b.sourceId;
        if (!cid || seen.has(cid.replace(/-/g, ""))) continue;
        try { node.children.push(await visit(cid, depth + 1)); } catch (e: any) { opts.log?.(`  ⚠ sub-page ${cid}: ${e?.message ?? e}`); }
      }
    }
    return node;
  };
  return visit(rootId, 0);
}

export type Downloaded = { name: string; mime: string; bytes: Uint8Array };

/** Download every image (and url icon/cover) in the tree. Drime-hosted files
 *  get the Drime token; nothing else ever does. */
export async function downloadImages(root: ExportNode, drime?: DrimeClient, log?: (s: string) => void): Promise<Map<string, Downloaded>> {
  const urls = new Set<string>();
  const walk = (n: ExportNode) => {
    for (const b of collectBlocks(n.page.blocks, "image")) if (b.url && /^https?:/i.test(b.url)) urls.add(b.url);
    for (const u of [n.page.icon, n.page.cover]) if (u && /^https?:/i.test(u)) urls.add(u);
    n.children.forEach(walk);
  };
  walk(root);
  const out = new Map<string, Downloaded>();
  const used = new Set<string>();
  const drimeOrigins = drime ? [new URL(drime.appOrigin).origin, new URL(drime.base).origin] : [];
  let k = 0;
  for (const u of urls) {
    try {
      const sameDrime = drime && drimeOrigins.includes(new URL(u).origin);
      const res = await fetch(u, { headers: sameDrime ? { Authorization: `Bearer ${drime!.token}` } : {} });
      if (!res.ok) { log?.(`  ⚠ image ${u}: HTTP ${res.status}`); continue; }
      const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim();
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length) continue;
      const fromUrl = decodeURIComponent(new URL(u).pathname.split("/").pop() ?? "");
      let name = isImageName(fromUrl) ? safeFileName(fromUrl.replace(/\.[^.]+$/, "")) + fromUrl.slice(fromUrl.lastIndexOf(".")) : `image-${++k}.${extForMime(mime || "image/png")}`;
      while (used.has(name.toLowerCase())) name = name.replace(/(\.[^.]+)$/, `-${++k}$1`);
      used.add(name.toLowerCase());
      out.set(u, { name, mime: mime || "application/octet-stream", bytes });
    } catch (e: any) { log?.(`  ⚠ image ${u}: ${e?.message ?? e}`); }
  }
  return out;
}

const writeFile = (p: string, data: string | Uint8Array) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); };

/** Markdown / Obsidian export. Returns written file paths. */
export function writeMarkdownExport(root: ExportNode, images: Map<string, Downloaded>, out: string, flavor: "obsidian" | "gfm", opts: { single?: boolean } = {}): string[] {
  const files = pagesToVault([root], { flavor, imageFile: (u) => images.get(u)?.name, sourceOf: (n) => n.urls?.[0] });
  const written: string[] = [];
  const base = opts.single ? dirname(out) : out;
  for (const f of files) {
    const p = opts.single && f === files[0] ? out : join(base, f.path);
    writeFile(p, f.text); written.push(p);
  }
  for (const img of images.values()) { const p = join(base, "attachments", img.name); writeFile(p, img.bytes); written.push(p); }
  return written;
}

function htmlPaths(root: ExportNode): Map<ExportNode, string> {
  const m = new Map<ExportNode, string>();
  const assign = (nodes: ExportNode[], dir: string) => {
    const used = new Set<string>();
    for (const n of nodes) {
      let b = safeFileName(n.page.title); let k = 2;
      while (used.has(b.toLowerCase())) b = `${safeFileName(n.page.title)} ${k++}`;
      used.add(b.toLowerCase());
      m.set(n, joinPath(dir, b));
      assign(n.children, joinPath(dir, b));
    }
  };
  assign([root], "");
  return m;
}

/** HTML pages (one standalone file per page). Images inline (data URIs) or
 *  linked from `assets/`. Returns [{ node, path, html }] (paths relative to out). */
export function renderHtmlExport(root: ExportNode, images: Map<string, Downloaded>, opts: { inlineImages?: boolean } = {}): { node: ExportNode; path: string; html: string }[] {
  const paths = htmlPaths(root);
  const byId = new Map<string, ExportNode>();
  for (const n of paths.keys()) { byId.set(n.id.replace(/-/g, "").toLowerCase(), n); }
  const idIn = (s: string) => /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i.exec(s)?.[1]?.replace(/-/g, "").toLowerCase();
  const out: { node: ExportNode; path: string; html: string }[] = [];
  for (const [n, p] of paths) {
    const up = "../".repeat(p.split("/").length - 1);
    const rel = (t: ExportNode) => encodeURI(up + paths.get(t)! + ".html");
    const html = irToHtml(n.page, {
      mapImage: (u) => {
        const d = images.get(u);
        if (!d) return undefined;
        return opts.inlineImages === false ? encodeURI(`${up}assets/${d.name}`) : `data:${d.mime};base64,${bytesToBase64(d.bytes)}`;
      },
      mapLink: (h) => { const id = idIn(h); const t = id ? byId.get(id) : undefined; return t ? rel(t) : undefined; },
      childPage: (b: IRBlock) => {
        const id = (b.targetId ?? b.sourceId ?? "").replace(/-/g, "").toLowerCase();
        const t = byId.get(id);
        if (t) return `<a class="child-page" href="${rel(t)}">📄 ${t.page.title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</a>`;
        const label = (b.text ?? []).map((x) => x.text).join("") || "Sub-page";
        return `<p class="child-page">📄 ${label.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`;
      },
    });
    out.push({ node: n, path: p + ".html", html });
  }
  return out;
}

export { baseOf };
