/**
 * `drime-notion export-files` — write a Drime or Notion page (tree) as files:
 *   markdown (GFM) | obsidian (vault: front-matter, [[wikilinks]], attachments/)
 *   html (standalone file per page, small CSS, images inline or linked)
 *   pdf (HTML rendered by a local headless Chromium; optional, never installed)
 * (The built-in `export` writes the .drime.json hub format.)
 */
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import {
  DrimeSource, NotionSource, NotionPublicSource, notionIdFrom, safeFileName,
  type IRPage, type DrimeClient,
} from "../../../core/src/index.ts";
import { arg, has, emit, info, drimeClient, notionClient, recordRun, type Command } from "../context.ts";
import { readExportTree, downloadImages, writeMarkdownExport, renderHtmlExport, type PageReader } from "../files/export.ts";
import { findPdfRenderer, pdfPageCount, PDF_HELP } from "../files/pdf.ts";

const FORMATS = ["markdown", "obsidian", "html", "pdf"] as const;
type Fmt = typeof FORMATS[number];

const USAGE = `drime-notion export-files --to <${FORMATS.join("|")}> (--page <drime page uuid> | --url <notion page url|id>)
    [--out <dir|file>] [--recursive] [--images inline|link] [--json]

  markdown   GFM .md (+ attachments/)          obsidian  vault: front-matter, [[wikilinks]], attachments/
  html       standalone .html per page         pdf       needs a local headless Chromium (Playwright)
  --recursive follows sub-pages (folders mirror the page tree). Notion uses NOTION_TOKEN when set,
  else the public (published) page.`;

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function makeReader(): { reader: PageReader; rootId: string; drime?: DrimeClient } {
  const page = arg(["--page"]);
  const url = arg(["--url"]);
  if (page && isUuid(page) && arg(["--from"]) !== "notion") {
    const drime = drimeClient();
    const src = new DrimeSource(drime);
    return { reader: { kind: "drime", getPage: (id) => src.getPage(id), urlsOf: (id) => [drime.pageUrl(id), id], pageUrl: (id) => drime.pageUrl(id) }, rootId: page, drime };
  }
  const loc = url ?? page;
  if (!loc) throw new Error(`usage:\n${USAGE}`);
  const id = notionIdFrom(loc);
  if (process.env.NOTION_TOKEN && !has("--public")) {
    const src = new NotionSource(notionClient());
    return { reader: { kind: "notion", getPage: (pid) => src.getPage(pid), urlsOf: (pid, p: IRPage) => [p.sourceUrl ?? "", pid].filter(Boolean), pageUrl: (pid) => `https://www.notion.so/${pid.replace(/-/g, "")}` }, rootId: id };
  }
  const pub = new NotionPublicSource(loc);
  return { reader: { kind: "notion", getPage: (pid) => pub.getPageById(pid), urlsOf: (pid, p: IRPage) => [p.sourceUrl ?? "", pid].filter(Boolean), pageUrl: (pid) => `https://www.notion.so/${pid.replace(/-/g, "")}` }, rootId: pub.pageId };
}

async function run() {
  const to = arg(["--to"]) as Fmt | undefined;
  if (!to || !FORMATS.includes(to)) throw new Error(`usage:\n${USAGE}`);
  const recursive = has("--recursive") || has("-r");
  const { reader, rootId, drime } = makeReader();
  let renderer = null;
  if (to === "pdf") {
    renderer = await findPdfRenderer();
    if (!renderer) throw new Error(PDF_HELP);
    info(`  pdf renderer: ${renderer.kind} (${renderer.detail})`);
  }
  info(`→ reading ${reader.kind} page${recursive ? " tree" : ""}…`);
  const root = await readExportTree(reader, rootId, { recursive, log: info });
  const images = await downloadImages(root, drime, info);
  const ext = to === "html" ? ".html" : to === "pdf" ? ".pdf" : ".md";
  const out = arg(["--out", "-o"]) ?? (recursive ? safeFileName(root.page.title) : safeFileName(root.page.title) + ext);
  const single = !recursive && extname(out).toLowerCase() === ext;
  const written: string[] = [];
  let pages = 0;

  if (to === "markdown" || to === "obsidian") {
    written.push(...writeMarkdownExport(root, images, out, to === "obsidian" ? "obsidian" : "gfm", { single }));
    pages = written.filter((f) => f.endsWith(".md")).length;
  } else {
    const inline = to === "pdf" || arg(["--images"], "inline") !== "link";
    const docs = renderHtmlExport(root, images, { inlineImages: inline });
    pages = docs.length;
    const base = single ? dirname(out) : out;
    for (const d of docs) {
      const target = single ? out : join(base, to === "pdf" ? d.path.replace(/\.html$/, ".pdf") : d.path);
      mkdirSync(dirname(target), { recursive: true });
      if (to === "html") writeFileSync(target, d.html);
      else {
        await renderer!.render(d.html, target);
        const n = pdfPageCount(new Uint8Array(readFileSync(target)));
        info(`  ${target}: ${n} page(s)`);
      }
      written.push(target);
      if (single) break;
    }
    if (!inline) for (const img of images.values()) { const p = join(base, "assets", img.name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, img.bytes); written.push(p); }
  }
  recordRun({ cmd: "export-files", to, source: reader.kind, pages, files: written.length, images: images.size });
  emit({ to, source: reader.kind, pages, images: images.size, out, files: written },
    `✓ exported ${pages} page(s)${images.size ? ` and ${images.size} image(s)` : ""} as ${to} → ${out}\n`);
}

export const commands: Command[] = [
  { name: "export-files", summary: "export a Drime/Notion page (tree) as Markdown, Obsidian vault, HTML or PDF", usage: USAGE, run },
];
