/**
 * File-system side of `import-files`: walk a folder / unpack a zip / read a
 * file, and hand the text to the pure core converters, which return a DocTree.
 * Asset paths in the returned tree are absolute (or carry in-memory bytes).
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, basename, dirname, resolve, extname, sep } from "node:path";
import {
  buildVaultTree, buildConfluenceTree, buildEnexTree, parseEnex, gdocHtmlToIR,
  mapBlockRefs, normPath, joinPath, dirOf, baseOf, safeDecode, mimeOf, ASSET_REF,
  type DocTree, type DocNode, type DocAsset,
} from "../../../core/src/index.ts";
import { readZip } from "./zip.ts";

export type ImportFormat = "markdown" | "obsidian" | "confluence" | "gdoc" | "enex";
export const IMPORT_FORMATS: ImportFormat[] = ["markdown", "obsidian", "confluence", "gdoc", "enex"];

type VFile = { path: string; text?: string; abs?: string; data?: Uint8Array };

const TEXT_EXT = /\.(md|markdown|html?|enex|xml|txt)$/i;
const MAX_FILES = 20000;

/** List files under a folder (relative POSIX paths), skipping dot-dirs and node_modules. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      if (f.startsWith(".") || f === "node_modules") continue;
      const p = join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(relative(root, p).split(sep).join("/"));
      if (out.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files under ${root}; point --path at a smaller folder`);
    }
  };
  walk(root);
  return out;
}

function folderFiles(root: string, wantText: RegExp): VFile[] {
  return listFiles(root).map((p) => {
    const abs = join(root, p);
    return wantText.test(p) ? { path: p, text: readFileSync(abs, "utf8"), abs } : { path: p, abs };
  });
}

function zipFiles(file: string, wantText: RegExp): VFile[] {
  const dec = new TextDecoder("utf-8");
  return readZip(new Uint8Array(readFileSync(file))).map((e) => (wantText.test(e.name) ? { path: normPath(e.name), text: dec.decode(e.data), data: e.data } : { path: normPath(e.name), data: e.data }));
}

/** Strip a single shared top-level folder (zips usually wrap everything in one). */
function unwrapSingleDir(files: VFile[]): { files: VFile[]; dirName?: string } {
  const tops = new Set(files.map((f) => f.path.split("/")[0]));
  if (tops.size === 1 && files.every((f) => f.path.includes("/"))) {
    const dirName = [...tops][0];
    return { files: files.map((f) => ({ ...f, path: f.path.slice(dirName.length + 1) })), dirName };
  }
  return { files };
}

/** Make the tree's assets self-contained: absolute paths or bytes. */
function bindAssets(tree: DocTree, files: VFile[]): DocTree {
  const byPath = new Map(files.map((f) => [f.path, f] as const));
  for (const [key, a] of Object.entries(tree.assets)) {
    if (a.data || !a.path) continue;
    const f = byPath.get(a.path);
    if (f?.data) tree.assets[key] = { ...a, data: f.data, path: undefined };
    else if (f?.abs) tree.assets[key] = { ...a, path: f.abs };
  }
  return tree;
}

function loadVault(path: string, flavor: "obsidian" | "gfm", asDatabase: boolean): DocTree {
  const st = statSync(path);
  if (st.isDirectory()) {
    const files = folderFiles(path, /\.md$/i);
    return bindAssets(buildVaultTree(files, { rootTitle: basename(resolve(path)), asDatabase, flavor }), files);
  }
  if (/\.zip$/i.test(path)) {
    const un = unwrapSingleDir(zipFiles(path, /\.md$/i));
    return bindAssets(buildVaultTree(un.files, { rootTitle: un.dirName ?? basename(path, ".zip"), asDatabase, flavor }), un.files);
  }
  // a single note: resolve its links/images against its own folder
  const dir = dirname(resolve(path));
  const name = basename(path);
  let files: VFile[];
  try { files = folderFiles(dir, /\.md$/i).filter((f) => f.path === name || !/\.md$/i.test(f.path)); }
  catch { files = [{ path: name, text: readFileSync(path, "utf8"), abs: resolve(path) }]; }
  const tree = bindAssets(buildVaultTree(files, { rootTitle: name, flavor }), files);
  const node = tree.roots[0].children.find((c) => c.key === name);
  if (!node) throw new Error(`could not read ${path}`);
  return { roots: [node], assets: tree.assets, warnings: tree.warnings };
}

function loadConfluence(path: string): DocTree {
  const st = statSync(path);
  let files: VFile[]; let title: string | undefined;
  if (st.isDirectory()) { files = folderFiles(path, /\.html?$/i); }
  else if (/\.zip$/i.test(path)) { const un = unwrapSingleDir(zipFiles(path, /\.html?$/i)); files = un.files; title = un.dirName; }
  else {
    const dir = dirname(resolve(path));
    const name = basename(path);
    files = [{ path: name, text: readFileSync(path, "utf8"), abs: resolve(path) }];
    // attachments live under ./attachments next to the page
    if (existsSync(join(dir, "attachments"))) files.push(...listFiles(join(dir, "attachments")).map((p) => ({ path: `attachments/${p}`, abs: join(dir, "attachments", p) })));
  }
  return bindAssets(buildConfluenceTree(files, { rootTitle: title }), files);
}

/** Google Docs: an exported .html (with ./images), a "Web page (zipped)" download, or a folder of them. */
function loadGdoc(path: string): DocTree {
  const st = statSync(path);
  let files: VFile[]; let rootTitle: string;
  if (st.isDirectory()) { files = folderFiles(path, /\.html?$/i); rootTitle = basename(resolve(path)); }
  else if (/\.zip$/i.test(path)) { files = unwrapSingleDir(zipFiles(path, /\.html?$/i)).files; rootTitle = basename(path, ".zip"); }
  else {
    const dir = dirname(resolve(path));
    files = [{ path: basename(path), text: readFileSync(path, "utf8"), abs: resolve(path) }];
    if (existsSync(join(dir, "images"))) files.push(...listFiles(join(dir, "images")).map((p) => ({ path: `images/${p}`, abs: join(dir, "images", p) })));
    rootTitle = basename(path);
  }
  const byLower = new Map(files.map((f) => [f.path.toLowerCase(), f] as const));
  const assets: Record<string, DocAsset> = {};
  const warnings: string[] = [];
  const nodes: DocNode[] = files.filter((f) => f.text !== undefined).map((f) => {
    const { title, blocks } = gdocHtmlToIR(f.text!);
    mapBlockRefs(blocks, {
      image: (u) => {
        if (/^(https?|data):/i.test(u)) return undefined;
        const p = joinPath(dirOf(f.path), safeDecode(u));
        const hit = byLower.get(p.toLowerCase());
        if (!hit) { warnings.push(`${f.path}: missing image ${u}`); return ""; }
        assets[hit.path] ??= { name: baseOf(hit.path), mime: mimeOf(hit.path), ...(hit.data ? { data: hit.data } : { path: hit.abs }) };
        return ASSET_REF + hit.path;
      },
    });
    return { key: f.path, page: { title: title || basename(f.path, extname(f.path)), blocks, sourceId: f.path }, children: [] };
  });
  if (!nodes.length) throw new Error(`no .html document found in ${path}`);
  const roots = nodes.length === 1 ? nodes : [{ key: "/", page: { title: rootTitle, blocks: [], sourceId: "/" }, children: nodes }];
  return { roots, assets, warnings };
}

function loadEnex(path: string): DocTree {
  const st = statSync(path);
  const files = st.isDirectory() ? listFiles(path).filter((p) => /\.enex$/i.test(p)).map((p) => join(path, p)) : [path];
  if (!files.length) throw new Error(`no .enex files in ${path}`);
  const trees = files.map((f, i) => buildEnexTree(parseEnex(readFileSync(f, "utf8")), { notebookTitle: basename(f, extname(f)), keyPrefix: files.length > 1 ? `${i}:` : "" }));
  if (trees.length === 1) return trees[0];
  return {
    roots: [{ key: "/", page: { title: basename(resolve(path)), blocks: [], sourceId: "/" }, children: trees.flatMap((t) => t.roots) }],
    assets: Object.assign({}, ...trees.map((t) => t.assets)),
    warnings: trees.flatMap((t) => t.warnings),
  };
}

export function loadDocTree(from: ImportFormat, path: string, opts: { asDatabase?: boolean } = {}): DocTree {
  if (!existsSync(path)) throw new Error(`no such file or folder: ${path}`);
  switch (from) {
    case "markdown": return loadVault(path, "gfm", !!opts.asDatabase);
    case "obsidian": return loadVault(path, "obsidian", !!opts.asDatabase);
    case "confluence": return loadConfluence(path);
    case "gdoc": return loadGdoc(path);
    case "enex": return loadEnex(path);
    default: throw new Error(`unknown --from ${from} (expected ${IMPORT_FORMATS.join("|")})`);
  }
}

/** Bytes of an asset (in-memory or from disk). */
export function readAsset(a: DocAsset): Uint8Array {
  if (a.data) return a.data;
  if (a.path) return new Uint8Array(readFileSync(a.path));
  throw new Error(`asset ${a.name} has no data`);
}

export { TEXT_EXT };
