/**
 * Obsidian vault / Markdown folder <-> DocTree. Pure: the shell lists the
 * files and reads their text; this module decides the page tree.
 *
 * Import rules
 *  - every folder is a parent page; a folder note (`Folder.md` beside the
 *    folder, or `Folder/Folder.md` / `Folder/index.md` inside) supplies its body;
 *  - `[[wikilinks]]` and relative `.md` links -> `doc:<key>` (resolved by the
 *    writer to the created page's URL); unresolvable ones keep their text;
 *  - `![[img.png]]` / `![](rel/img.png)` -> `asset:<path>` image blocks;
 *  - front-matter: `title`, `icon`, `cover`/`banner`, `tags` are kept
 *    (tags as a leading `#tag` line); other keys are kept as properties and
 *    become columns when a folder is imported `asDatabase`.
 */
import type { IRBlock, IRDatabase, IRInline, IRPage, IRProperty, IRPropertyType, IRCell } from "../ir.ts";
import { parseMarkdown, irToMarkdown, WIKILINK, type MarkdownRenderOptions } from "./markdown.ts";
import { stringifyFrontMatter, type FrontMatter, type FrontValue } from "./frontmatter.ts";
import {
  DOC_REF, ASSET_REF, mapBlockRefs, normPath, dirOf, baseOf, stripExt, joinPath, safeDecode, isImageName, mimeOf, safeFileName,
  type DocNode, type DocTree,
} from "./tree.ts";

export type VaultFile = { path: string; text?: string };
export type VaultImportOptions = {
  /** Title of the root page (usually the vault folder name). */
  rootTitle?: string;
  /** Fold folders whose notes share front-matter keys into an inline database. */
  asDatabase?: boolean;
  /** Markdown flavor: "obsidian" keeps single newlines as line breaks. */
  flavor?: "obsidian" | "gfm";
};

const META_KEYS = new Set(["title", "icon", "cover", "banner", "tags", "tag", "aliases", "alias", "cssclasses", "cssclass", "source", "drime_id", "notion_id"]);
const IGNORED = (p: string) => p.split("/").some((part) => part.startsWith(".") || part === "node_modules");

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

export function tagsOf(fm: FrontMatter | null | undefined): string[] {
  const raw = fm?.tags ?? fm?.tag;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,\s]+/) : [];
  return [...new Set(list.map((t) => String(t ?? "").replace(/^#/, "").trim()).filter(Boolean))];
}

/** The leading "#a #b" paragraph a tagged note gets in the target. */
export function tagsBlock(tags: string[]): IRBlock {
  return { type: "paragraph", text: [{ text: tags.map((t) => `#${t.replace(/\s+/g, "-")}`).join(" ") }] };
}
/** If the first block is a tags line, return the tags (and the remaining blocks). */
export function liftTags(blocks: IRBlock[]): { tags: string[]; blocks: IRBlock[] } {
  const first = blocks[0];
  if (first?.type === "paragraph" && !first.children?.length) {
    const t = (first.text ?? []).map((r) => r.text).join("").trim();
    if (t && /^(#[\p{L}\p{N}_/-]+)(\s+#[\p{L}\p{N}_/-]+)*$/u.test(t) && !(first.text ?? []).some((r) => r.href)) {
      return { tags: t.split(/\s+/).map((x) => x.slice(1)), blocks: blocks.slice(1) };
    }
  }
  return { tags: [], blocks };
}

function strVal(v: FrontValue | undefined): string | undefined {
  if (v === undefined || v === null) return undefined;
  return Array.isArray(v) ? v.map(String).join(", ") : String(v);
}

export function buildVaultTree(files: VaultFile[], opts: VaultImportOptions = {}): DocTree {
  const warnings: string[] = [];
  const all = files.map((f) => ({ ...f, path: normPath(f.path) })).filter((f) => f.path && !IGNORED(f.path));
  const notes = all.filter((f) => /\.md$/i.test(f.path));
  const attachments = all.filter((f) => !/\.md$/i.test(f.path));
  const softBreak = (opts.flavor ?? "obsidian") === "obsidian" ? "newline" as const : "space" as const;

  // folders (every ancestor dir of any file)
  const folders = new Set<string>();
  for (const f of all) { let d = dirOf(f.path); while (d) { folders.add(d); d = dirOf(d); } }
  // only folders that (transitively) contain notes become pages
  const noteDirs = new Set<string>();
  for (const n of notes) { let d = dirOf(n.path); while (d) { noteDirs.add(d); d = dirOf(d); } }

  // folder notes
  const folderNote = new Map<string, string>(); // folder -> note path
  for (const d of noteDirs) {
    const base = baseOf(d);
    const cands = [joinPath(dirOf(d), `${base}.md`), joinPath(d, `${base}.md`), joinPath(d, "index.md"), joinPath(d, "README.md")];
    const hit = cands.find((c) => notes.some((n) => n.path.toLowerCase() === c.toLowerCase()));
    if (hit) folderNote.set(d, notes.find((n) => n.path.toLowerCase() === hit.toLowerCase())!.path);
  }
  const usedAsFolderNote = new Set(folderNote.values());

  // parse notes
  type Parsed = { path: string; fm: FrontMatter | null; blocks: IRBlock[]; title: string };
  const parsed = new Map<string, Parsed>();
  for (const n of notes) {
    const { frontMatter, blocks } = parseMarkdown(n.text ?? "", { softBreak });
    const title = strVal(frontMatter?.title) ?? stripExt(baseOf(n.path));
    parsed.set(n.path, { path: n.path, fm: frontMatter, blocks, title });
  }

  // keys: notes keyed by path; folders keyed by "dir/"
  const keyOfNote = (p: string): string => {
    for (const [d, np] of folderNote) if (np === p) return `${d}/`;
    return p;
  };

  // --- link resolution ---
  const byLowerPath = new Map<string, string>();
  const byBase = new Map<string, string[]>();
  for (const n of notes) {
    byLowerPath.set(stripExt(n.path).toLowerCase(), n.path);
    const b = stripExt(baseOf(n.path)).toLowerCase();
    byBase.set(b, [...(byBase.get(b) ?? []), n.path]);
    const t = parsed.get(n.path)!.title.toLowerCase();
    if (t !== b) byBase.set(t, [...(byBase.get(t) ?? []), n.path]);
  }
  const attByLower = new Map(attachments.map((a) => [a.path.toLowerCase(), a.path] as const));
  const attByBase = new Map<string, string[]>();
  for (const a of attachments) { const b = baseOf(a.path).toLowerCase(); attByBase.set(b, [...(attByBase.get(b) ?? []), a.path]); }
  const shortest = (cands: string[] | undefined, fromDir: string) => {
    if (!cands?.length) return undefined;
    const same = cands.find((c) => dirOf(c) === fromDir);
    return same ?? [...cands].sort((a, b) => a.split("/").length - b.split("/").length || natural(a, b))[0];
  };
  const resolveNote = (target: string, fromDir: string): string | undefined => {
    const t = target.replace(/\.md$/i, "").toLowerCase();
    return byLowerPath.get(normPath(joinPath(fromDir, t)).toLowerCase()) ?? byLowerPath.get(normPath(t)) ?? shortest(byBase.get(baseOf(t)), fromDir);
  };
  const resolveAttachment = (target: string, fromDir: string): string | undefined => {
    const t = target.toLowerCase();
    return attByLower.get(joinPath(fromDir, t).toLowerCase()) ?? attByLower.get(normPath(t)) ?? shortest(attByBase.get(baseOf(t)), fromDir);
  };
  const assets: DocTree["assets"] = {};
  const assetRef = (p: string) => { assets[p] ??= { name: baseOf(p), path: p, mime: mimeOf(p) }; return ASSET_REF + p; };

  const resolveRefs = (blocks: IRBlock[], notePath: string) => {
    const fromDir = dirOf(notePath);
    mapBlockRefs(blocks, {
      href: (h) => {
        let target: string | undefined;
        if (h.startsWith(WIKILINK)) target = h.slice(WIKILINK.length).split(/#/)[0].trim();
        else if (!/^[a-z][\w+.-]*:/i.test(h) && !h.startsWith("#")) target = safeDecode(h.split("#")[0]);
        else return undefined; // external url / anchor: unchanged
        if (!target) return ""; // same-note heading link
        if (!/\.[a-z0-9]{1,5}$/i.test(target) || /\.md$/i.test(target)) {
          const p = resolveNote(target, fromDir);
          if (p) return DOC_REF + keyOfNote(p);
        }
        const a = resolveAttachment(target, fromDir);
        if (a) return assetRef(a);
        warnings.push(`${notePath}: unresolved link "${target}"`);
        return "";
      },
      image: (u) => {
        if (/^(https?|data):/i.test(u)) return undefined;
        const target = safeDecode(u.startsWith(WIKILINK) ? u.slice(WIKILINK.length) : u).split("|")[0].trim();
        const a = resolveAttachment(target, dirOf(notePath));
        if (a) return assetRef(a);
        warnings.push(`${notePath}: missing image "${target}"`);
        return "";
      },
    });
  };

  const noteNode = (p: string, key = p): DocNode => {
    const n = parsed.get(p)!;
    resolveRefs(n.blocks, p);
    const page: IRPage = { title: n.title, blocks: n.blocks, sourceId: p };
    const icon = strVal(n.fm?.icon); if (icon) page.icon = icon;
    const cover = strVal(n.fm?.cover ?? n.fm?.banner); if (cover && /^https?:/i.test(cover)) page.cover = cover;
    const tags = tagsOf(n.fm);
    const props: FrontMatter = {};
    for (const [k, v] of Object.entries(n.fm ?? {})) if (!META_KEYS.has(k)) props[k] = v;
    return { key, page, children: [], ...(tags.length ? { tags } : {}), ...(Object.keys(props).length ? { properties: props } : {}) };
  };

  const buildFolder = (dir: string): DocNode[] => {
    const childDirs = [...noteDirs].filter((d) => dirOf(d) === dir).sort(natural);
    const childNotes = notes.filter((n) => dirOf(n.path) === dir && !usedAsFolderNote.has(n.path)).map((n) => n.path).sort((a, b) => natural(baseOf(a), baseOf(b)));
    const out: DocNode[] = [];
    for (const d of childDirs) {
      const fnote = folderNote.get(d);
      const node: DocNode = fnote ? noteNode(fnote, `${d}/`) : { key: `${d}/`, page: { title: baseOf(d), blocks: [], sourceId: `${d}/` }, children: [] };
      node.children = buildFolder(d);
      if (opts.asDatabase) maybeDatabase(node);
      out.push(node);
    }
    for (const p of childNotes) out.push(noteNode(p));
    return out;
  };

  const maybeDatabase = (node: DocNode) => {
    const rows = node.children;
    if (rows.length < 2 || rows.some((r) => r.children.length || r.database)) return;
    const fms = rows.map((r) => parsed.get(r.page.sourceId ?? ""));
    if (fms.some((f) => !f?.fm)) return;
    const keys = new Map<string, number>();
    for (const f of fms) for (const k of Object.keys(f!.fm!)) if (k !== "title" && k !== "icon" && k !== "cover") keys.set(k, (keys.get(k) ?? 0) + 1);
    if (!keys.size || [...keys.values()].some((c) => c * 2 < rows.length)) return;
    node.database = notesToDatabase(node.page.title, rows, [...keys.keys()]);
    node.children = [];
  };

  const rootChildren = buildFolder("");
  const root: DocNode = { key: "/", page: { title: opts.rootTitle ?? "Vault", blocks: [], sourceId: "/" }, children: rootChildren };
  if (opts.asDatabase) maybeDatabase(root);
  return { roots: [root], assets, warnings };
}

function inferType(key: string, vals: FrontValue[]): IRPropertyType {
  const present = vals.filter((v) => v !== null && v !== undefined && v !== "");
  if (/^tags?$/i.test(key) || present.some(Array.isArray)) return "multi_select";
  if (!present.length) return "text";
  if (present.every((v) => typeof v === "boolean")) return "checkbox";
  if (present.every((v) => typeof v === "number")) return "number";
  if (present.every((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(v))) return "date";
  if (present.every((v) => typeof v === "string" && /^https?:\/\/\S+$/.test(v))) return "url";
  const distinct = new Set(present.map(String));
  if (present.every((v) => typeof v === "string" && v.length <= 40) && distinct.size <= Math.max(2, Math.ceil(present.length / 2)) && distinct.size < present.length) return "select";
  return "text";
}

/** Fold notes (with front-matter in `properties` / `tags`) into an IRDatabase. */
export function notesToDatabase(title: string, rows: DocNode[], keys: string[]): IRDatabase {
  const valOf = (r: DocNode, k: string): FrontValue => (/^tags?$/i.test(k) ? (r.tags ?? []) : (r.properties?.[k] ?? null));
  const properties: IRProperty[] = [{ name: "Name", type: "text", isTitle: true }];
  for (const k of keys) {
    const type = inferType(k, rows.map((r) => valOf(r, k)));
    const p: IRProperty = { name: k, type };
    if (type === "select" || type === "multi_select") {
      const names = new Set<string>();
      for (const r of rows) { const v = valOf(r, k); for (const x of Array.isArray(v) ? v : [v]) if (x !== null && x !== "") names.add(String(x)); }
      p.options = [...names].map((name) => ({ name }));
    }
    properties.push(p);
  }
  return {
    title,
    properties,
    rows: rows.map((r) => {
      const cells: Record<string, IRCell> = {};
      for (const p of properties.slice(1)) {
        const v = valOf(r, p.name);
        cells[p.name] = p.type === "multi_select" ? (Array.isArray(v) ? v.map(String) : v === null ? [] : [String(v)])
          : p.type === "number" ? (typeof v === "number" ? v : null)
          : p.type === "checkbox" ? v === true
          : v === null ? null : Array.isArray(v) ? v.join(", ") : String(v);
      }
      return { title: r.page.title, cells, ...(r.page.blocks.length ? { body: r.page.blocks } : {}), sourceId: r.key };
    }),
  };
}

// --- export: page tree -> vault files ------------------------------------------------

export type ExportNode = {
  id: string;              // source id (Drime note id / Notion page id)
  urls?: string[];         // every URL other pages may use to link here
  page: IRPage;
  children: ExportNode[];
};

export type VaultExportOptions = {
  flavor?: "obsidian" | "gfm";
  /** Local file name (already downloaded into `attachments/`) for an image url. */
  imageFile?: (url: string) => string | undefined;
  attachmentsDir?: string; // default "attachments"
  /** Front-matter `source` value for a node (e.g. its URL). */
  sourceOf?: (n: ExportNode) => string | undefined;
};

export type VaultOutFile = { path: string; text: string };

/** Render a page tree to Obsidian/GFM markdown files: `Title.md` with its
 *  children in a sibling `Title/` folder; links between exported pages become
 *  `[[wikilinks]]` (obsidian) or relative `.md` links (gfm). */
export function pagesToVault(roots: ExportNode[], opts: VaultExportOptions = {}): VaultOutFile[] {
  const flavor = opts.flavor ?? "obsidian";
  const attDir = opts.attachmentsDir ?? "attachments";
  const files: VaultOutFile[] = [];
  const pathOf = new Map<ExportNode, string>(); // without .md
  const assign = (nodes: ExportNode[], dir: string) => {
    const used = new Set<string>();
    for (const n of nodes) {
      let base = safeFileName(n.page.title); let k = 2;
      while (used.has(base.toLowerCase())) base = `${safeFileName(n.page.title)} ${k++}`;
      used.add(base.toLowerCase());
      const p = joinPath(dir, base);
      pathOf.set(n, p);
      assign(n.children, p);
    }
  };
  assign(roots, "");
  const baseCount = new Map<string, number>();
  for (const p of pathOf.values()) { const b = baseOf(p).toLowerCase(); baseCount.set(b, (baseCount.get(b) ?? 0) + 1); }
  const byUrl = new Map<string, ExportNode>();
  const norm = (u: string) => u.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
  for (const n of pathOf.keys()) {
    for (const u of [n.id, ...(n.urls ?? [])]) if (u) byUrl.set(norm(u), n);
  }
  const findNode = (href: string): ExportNode | undefined => {
    const direct = byUrl.get(norm(href));
    if (direct) return direct;
    const id = /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i.exec(href)?.[1];
    if (!id) return undefined;
    const want = id.replace(/-/g, "").toLowerCase();
    for (const n of pathOf.keys()) if (n.id.replace(/-/g, "").toLowerCase() === want) return n;
    return undefined;
  };

  const walk = (nodes: ExportNode[]) => {
    for (const n of nodes) {
      const p = pathOf.get(n)!;
      const depth = p.split("/").length - 1;
      const up = "../".repeat(depth);
      const { tags, blocks } = liftTags(n.page.blocks);
      const childIds = new Set(n.children.map((c) => c.id.replace(/-/g, "").toLowerCase()));
      const ropts: MarkdownRenderOptions = {
        flavor,
        mapLink: (href) => {
          const t = findNode(href);
          if (!t) return undefined;
          const tp = pathOf.get(t)!;
          if (flavor === "obsidian") return WIKILINK + ((baseCount.get(baseOf(tp).toLowerCase()) ?? 0) > 1 ? tp : baseOf(tp));
          return encodeURI(up + tp + ".md");
        },
        mapImage: (url) => {
          const f = opts.imageFile?.(url);
          if (!f) return undefined;
          return flavor === "obsidian" ? WIKILINK + f : encodeURI(`${up}${attDir}/${f}`);
        },
        childPage: (b) => {
          const sid = (b.targetId ?? b.sourceId ?? "").replace(/-/g, "").toLowerCase();
          if (sid && childIds.has(sid)) return null; // structural: it is a file in the child folder
          const t = sid ? findNode(sid) : undefined;
          const label = (b.text ?? []).map((x) => x.text).join("") || "Sub-page";
          if (t) {
            const tp = pathOf.get(t)!;
            return flavor === "obsidian" ? `[[${baseOf(tp)}]]` : `[${t.page.title}](${encodeURI(up + tp + ".md")})`;
          }
          return label;
        },
      };
      const fm: FrontMatter = {};
      if (safeFileName(n.page.title) !== n.page.title || baseOf(p) !== n.page.title) fm.title = n.page.title;
      if (n.page.icon) fm.icon = n.page.icon;
      if (n.page.cover) fm.cover = n.page.cover;
      if (tags.length) fm.tags = tags;
      const src = opts.sourceOf?.(n);
      if (src) fm.source = src;
      files.push({ path: p + ".md", text: stringifyFrontMatter(fm) + (Object.keys(fm).length ? "\n" : "") + irToMarkdown(blocks, ropts) });
      walk(n.children);
    }
  };
  walk(roots);
  return files;
}

/** Strip helper for a semantic comparison of two IR block lists (tests / verify):
 *  plain text per block with type, links reduced to a marker. */
export function semanticOutline(blocks: IRBlock[], link: (href: string) => string = (h) => h): string[] {
  const out: string[] = [];
  const runs = (rs?: IRInline[]) => (rs ?? []).map((r) => (r.href ? `[${r.text}](${link(r.href)})` : r.text)).join("");
  const walk = (bs: IRBlock[], d: number) => {
    for (const b of bs) {
      if (b.type === "child_page" || b.type === "child_database") continue;
      const body = b.type === "image" ? `image:${link(b.url ?? "")}` : b.type === "equation" ? b.latex ?? "" : b.type === "table" ? JSON.stringify((b.tableRows ?? []).map((r) => r.map((c) => runs(c)))) : runs(b.text);
      out.push(`${"  ".repeat(d)}${b.type}${b.type === "to_do" ? (b.checked ? "[x]" : "[ ]") : ""}: ${body}`);
      if (b.children) walk(b.children, d + 1);
    }
  };
  walk(blocks, 0);
  return out;
}

export { isImageName };
