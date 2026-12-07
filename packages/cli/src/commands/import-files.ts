/**
 * `drime-notion import-files` — import files from other tools:
 *   markdown | obsidian (folder = page tree, wikilinks, embeds, front-matter)
 *   confluence (HTML space export: folder or zip, or one page .html)
 *   gdoc (Google Docs "Web page" export: .html, zip or folder)
 *   enex (Evernote export: .enex file or folder of them)
 * into Drime (default) or Notion. (The built-in `import` reads from APIs.)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { arg, has, DRY, JSON_OUT, emit, info, drimeClient, notionClient, recordRun, type Command } from "../context.ts";
import { notionIdFrom } from "../../../core/src/index.ts";
import { loadDocTree, readAsset, IMPORT_FORMATS, type ImportFormat } from "../files/load.ts";
import { writeTreeToDrime, writeTreeToNotion, planTree, type WriteEvent } from "../files/write.ts";

const USAGE = `drime-notion import-files --from <${IMPORT_FORMATS.join("|")}> --path <file|folder|zip>
    [--to drime|notion] [--parent <drime note id | notion page id>] [--as-database] [--dry-run] [--json]

  markdown / obsidian  a .md file, or a folder (vault): folders become parent pages,
                       [[wikilinks]] link to the migrated pages, ![[image.png]] embeds are
                       uploaded, front-matter title/icon/tags are kept. --as-database turns a
                       folder of notes with shared front-matter keys into a database.
  confluence           an HTML space export (folder or .zip with index.html), or one page .html
  gdoc                 Google Docs "Download > Web page" (.zip, or the unzipped .html + images/)
  enex                 an Evernote .enex export (or a folder of them); attachments are uploaded`;

async function run() {
  const from = arg(["--from"]) as ImportFormat | undefined;
  const path = arg(["--path", "--file"]);
  if (!from || !path) throw new Error(`usage:\n${USAGE}`);
  if (!IMPORT_FORMATS.includes(from)) throw new Error(`unknown --from ${from} (expected ${IMPORT_FORMATS.join("|")})`);
  const to = arg(["--to"], "drime")!;
  if (to !== "drime" && to !== "notion") throw new Error(`unknown --to ${to} (expected drime|notion)`);
  const parent = arg(["--parent"]);

  info(`→ reading ${from} from ${path}…`);
  const tree = loadDocTree(from, path, { asDatabase: has("--as-database") });
  const plan = planTree(tree);
  for (const w of tree.warnings) info(`  ⚠ ${w}`);
  if (DRY) {
    emit({ dryRun: true, from, to, pages: plan.pages, databases: plan.databases, assets: plan.assets, warnings: tree.warnings, tree: plan.lines },
      `${plan.lines.join("\n")}\n(dry run) would create ${plan.pages} page(s)${plan.databases ? `, ${plan.databases} database(s)` : ""} and upload ${plan.assets} file(s) in ${to}${tree.warnings.length ? `; ${tree.warnings.length} warning(s)` : ""}\n`);
    return;
  }

  const onEvent = (e: WriteEvent) => {
    if (e.type === "page") info(`${"  ".repeat(e.depth)}• ${e.title}`);
    else if (e.type === "upload" && !e.ok) info(`  ⚠ upload failed: ${e.name}`);
    else if (e.type === "warn") info(`  ⚠ ${e.line}`);
  };
  const t0 = Date.now();
  let res;
  let manifest: string | undefined;
  if (to === "drime") {
    const drime = drimeClient();
    mkdirSync(".drime-notion/manifests", { recursive: true });
    manifest = `.drime-notion/manifests/import-${from}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    const m = manifest;
    info(`→ writing ${plan.pages} page(s) to Drime (workspace ${drime.workspaceId})…`);
    res = await writeTreeToDrime(drime, tree, { readAsset, onEvent, save: (map) => writeFileSync(m, JSON.stringify(map, null, 2)) }, parent);
  } else {
    if (!parent) throw new Error("--parent <notion page id> required for --to notion");
    info(`→ writing ${plan.pages} page(s) to Notion…`);
    res = await writeTreeToNotion(notionClient(), notionIdFrom(parent), tree, { readAsset, onEvent });
  }
  recordRun({ cmd: "import-files", from, to, pages: res.pages.length, databases: res.databases, uploads: res.uploads, failures: res.failedUploads.length, ms: Date.now() - t0 });
  const { idMap, ...summary } = res;
  emit({ ...summary, warnings: tree.warnings, manifest: manifest ?? null },
    `✓ imported ${res.pages.length} page(s)${res.databases ? `, ${res.databases} database(s)` : ""}${res.uploads ? `, ${res.uploads} file(s) uploaded` : ""} → ${to}\n  root: ${res.root.url}\n${manifest ? `  undo: drime-notion rollback --manifest ${manifest} --yes\n` : ""}${res.failedUploads.length ? `  ⚠ ${res.failedUploads.length} upload(s) failed: ${res.failedUploads.join(", ")}\n` : ""}`);
  if (res.failedUploads.length && !JSON_OUT) process.exitCode = 1;
}

export const commands: Command[] = [
  { name: "import-files", summary: "import Markdown/Obsidian, Confluence, Google Docs, Evernote files (→ Drime | Notion)", usage: USAGE, run },
];
