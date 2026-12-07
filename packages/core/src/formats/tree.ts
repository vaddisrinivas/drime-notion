/**
 * A neutral "document tree" every file importer produces (vault, Confluence
 * space, ENEX notebook, ...) and every writer consumes.
 *
 * Cross references are kept symbolic until write time:
 *   - `doc:<key>`   -> another node of the same import (resolved to the
 *                      created target page's URL by the writer)
 *   - `asset:<key>` -> a local file / embedded resource (uploaded by the writer)
 */
import type { IRBlock, IRDatabase, IRInline, IRPage } from "../ir.ts";
import type { FrontMatter } from "./frontmatter.ts";

export const DOC_REF = "doc:";
export const ASSET_REF = "asset:";

export type DocAsset = {
  name: string;          // file name to use when uploading
  mime?: string;
  data?: Uint8Array;     // in-memory bytes (ENEX, zip entries)
  path?: string;         // or a path the shell reads (vault / export folder)
};

export type DocNode = {
  key: string;           // stable id within the import (usually a relative path)
  page: IRPage;
  tags?: string[];
  properties?: FrontMatter;
  children: DocNode[];
  /** The node hosts an inline database (e.g. a folder imported --as-database). */
  database?: IRDatabase;
};

export type DocTree = {
  roots: DocNode[];
  assets: Record<string, DocAsset>;
  warnings: string[];
};

export function walkDocs(nodes: DocNode[], fn: (n: DocNode, depth: number, parent?: DocNode) => void, depth = 0, parent?: DocNode): void {
  for (const n of nodes) { fn(n, depth, parent); walkDocs(n.children, fn, depth + 1, n); }
}

export function countDocs(tree: DocTree): number {
  let n = 0; walkDocs(tree.roots, () => n++); return n;
}

export type RefMapper = {
  /** Rewrite an inline href; return "" to drop the link (keep the text). */
  href?: (href: string) => string | undefined;
  /** Rewrite an image url; return "" to drop the image. */
  image?: (url: string) => string | undefined;
};

function mapRuns(runs: IRInline[] | undefined, m: RefMapper): void {
  if (!runs || !m.href) return;
  for (const r of runs) {
    if (!r.href) continue;
    const v = m.href(r.href);
    if (v === "") delete r.href;
    else if (v !== undefined) r.href = v;
  }
}

/** Rewrite every link / image reference in a block list (in place), including
 *  table cells, nested children and inline database row bodies. Images whose
 *  mapper returns "" become an italic "missing image" paragraph. */
export function mapBlockRefs(blocks: IRBlock[], m: RefMapper): IRBlock[] {
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    mapRuns(b.text, m);
    for (const row of b.tableRows ?? []) for (const cell of row) mapRuns(cell, m);
    if ((b.type === "image" || b.type === "bookmark") && b.url) {
      const v = b.type === "image" ? m.image?.(b.url) : m.href?.(b.url);
      if (v === "") {
        if (b.type === "image") blocks[k] = { type: "paragraph", text: [{ text: `Missing image: ${b.caption || b.url}`, italic: true }] };
        else blocks[k] = { type: "paragraph", text: b.text?.length ? b.text : [{ text: b.url }] };
        continue;
      }
      if (v !== undefined) b.url = v;
    }
    if (b.children) mapBlockRefs(b.children, m);
    if (b.database) for (const r of b.database.rows) if (r.body) mapBlockRefs(r.body, m);
  }
  return blocks;
}

/** Collect every href / image url referenced by blocks (for planning). */
export function collectRefs(blocks: IRBlock[]): { hrefs: string[]; images: string[] } {
  const hrefs: string[] = []; const images: string[] = [];
  const runs = (rs?: IRInline[]) => { for (const r of rs ?? []) if (r.href) hrefs.push(r.href); };
  const walk = (bs: IRBlock[]) => {
    for (const b of bs) {
      runs(b.text);
      for (const row of b.tableRows ?? []) for (const c of row) runs(c);
      if (b.type === "image" && b.url) images.push(b.url);
      if (b.type === "bookmark" && b.url) hrefs.push(b.url);
      if (b.children) walk(b.children);
      if (b.database) for (const r of b.database.rows) if (r.body) walk(r.body);
    }
  };
  walk(blocks);
  return { hrefs, images };
}

/** Deep clone (IR is plain JSON). */
export function cloneBlocks<T>(x: T): T { return JSON.parse(JSON.stringify(x)) as T; }

// --- path helpers (POSIX-style relative paths; no node:path in core) ---------------

export function normPath(p: string): string {
  const out: string[] = [];
  for (const part of p.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return out.join("/");
}
export const dirOf = (p: string) => { const k = p.lastIndexOf("/"); return k < 0 ? "" : p.slice(0, k); };
export const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const stripExt = (p: string) => p.replace(/\.[^./]+$/, "");
export const joinPath = (...ps: string[]) => normPath(ps.filter(Boolean).join("/"));
export function safeDecode(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  bmp: "image/bmp", avif: "image/avif", pdf: "application/pdf", txt: "text/plain", md: "text/markdown", zip: "application/zip",
  mp4: "video/mp4", mp3: "audio/mpeg", csv: "text/csv", json: "application/json", html: "text/html",
};
export function mimeOf(name: string): string { return MIME[(/\.([^.]+)$/.exec(name)?.[1] ?? "").toLowerCase()] ?? "application/octet-stream"; }
export function extForMime(mime: string): string {
  const hit = Object.entries(MIME).find(([, m]) => m === mime.toLowerCase().split(";")[0].trim());
  return hit ? hit[0] : "bin";
}
export const isImageName = (n: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(n);

/** File-system-safe name for a page title (Obsidian rules: no \ / : * ? " < > | # ^ [ ]). */
export function safeFileName(title: string): string {
  const s = (title || "Untitled").replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 120).trim();
  return s || "Untitled";
}
