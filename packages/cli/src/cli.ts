#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import {
  pagePlainText, pageToDrimeJson, blockNoteDocToIR,
  fidelityReport, formatFidelity,
  DrimeClient, DrimeTarget, DrimeSource,
  NotionClient, NotionSource, NotionTarget, NotionPublicSource,
  type SourceAdapter, type TargetAdapter, type WriteResult, type IRDatabase,
} from "../../core/src/index.ts";
import { NotionJsonSource } from "./sources/notion-json.ts";
import { MarkdownSource } from "./sources/markdown.ts";
import { migrateTree, rehostBodyImages } from "./migrate.ts";

// --- tiny env loader (.env), no dependency ---
async function loadEnv() {
  if (!existsSync(".env")) return;
  const txt = await readFile(".env", "utf8");
  for (const line of txt.split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function arg(flags: string[], def?: string): string | undefined {
  const argv = process.argv;
  for (const f of flags) {
    const i = argv.indexOf(f);
    if (i >= 0 && argv[i + 1]) return argv[i + 1];
  }
  return def;
}

function drimeClient(): DrimeClient {
  const wsArg = arg(["--workspace", "--workspaceId"]);
  const wsId = wsArg !== undefined ? Number(wsArg) : (process.env.DRIME_WORKSPACE_ID ? Number(process.env.DRIME_WORKSPACE_ID) : 0);
  return new DrimeClient({
    token: process.env.DRIME_API_TOKEN ?? "",
    base: process.env.DRIME_BASE,
    workspaceId: wsId,
  });
}

function makeSource(): SourceAdapter {
  const from = arg(["--from"], "notion");
  const file = arg(["--file"]);
  const id = arg(["--page", "--id"]);
  switch (from) {
    case "notion":
      return new NotionSource(new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION }));
    case "notion-json":
      if (!file) throw new Error("--file required for --from notion-json");
      return new NotionJsonSource(file);
    case "markdown":
      if (!file) throw new Error("--file required for --from markdown");
      return new MarkdownSource(file);
    case "notion-public": {
      const u = arg(["--url", "--page", "--id"]);
      if (!u) throw new Error("--url (or --page) required for --from notion-public");
      return new NotionPublicSource(u);
    }
    case "drime":
      return new DrimeSource(drimeClient());
    default:
      throw new Error(`unknown --from ${from}`);
  }
}

function makeTarget(): TargetAdapter {
  const to = arg(["--to"], "drime");
  if (to === "drime") return new DrimeTarget(drimeClient());
  if (to === "notion") {
    const parent = arg(["--parent"]);
    if (!parent) throw new Error("--parent <notion page id> required for --to notion");
    return new NotionTarget(new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION }), parent);
  }
  throw new Error(`unknown --to ${to}`);
}

async function cmdImport() {
  const source = makeSource();
  const target = makeTarget();
  const dbId = arg(["--database", "--db"]);
  const id = dbId ?? arg(["--page", "--id", "--file"]) ?? "";

  // database mode: explicit --database, or a notion-json file that is a database
  let isDb = !!dbId;
  if (!isDb && (source as any).isDatabase) isDb = await (source as any).isDatabase();

  if (isDb) {
    if (!source.getDatabase) throw new Error(`${source.name} cannot read databases`);
    if (!target.writeDatabase) throw new Error(`${target.name} cannot write databases`);
    process.stderr.write(`→ reading database from ${source.name}…\n`);
    const db: IRDatabase = await source.getDatabase(id);
    process.stderr.write(`  "${db.title}"  (${db.properties.length} properties, ${db.rows.length} rows)\n`);
    process.stderr.write(`→ writing to ${target.name}…\n`);
    const res = await target.writeDatabase(db);
    process.stdout.write(`✓ ${res.title}\n  ${res.url}\n`);
    return;
  }

  process.stderr.write(`→ reading from ${source.name}…\n`);
  const page = await source.getPage(id);
  const blockCount = (function count(bs: any[]): number { return bs.reduce((n, b) => n + 1 + (b.children ? count(b.children) : 0), 0); })(page.blocks);
  process.stderr.write(`  "${page.title}"  (${blockCount} blocks, ${pagePlainText(page).length} chars)\n`);
  process.stderr.write(`→ writing to ${target.name}…\n`);
  const res = await target.writePage(page);
  process.stdout.write(`✓ ${res.title}\n  ${res.url}\n`);
}

async function cmdMigrate() {
  // Recursive Notion -> Drime tree migration. Two sources, same migrator:
  //   • public:   --url <published .notion.site page>   (no token, scrape)
  //   • official: --page <notion page id> [--from notion] (NOTION_TOKEN, private
  //               workspaces — the page must be shared with your integration)
  const u = arg(["--url", "--page", "--id"]);
  if (!u) throw new Error("migrate: --url <published notion page>  OR  --from notion --page <notion page id>");
  const from = arg(["--from"]);
  const official = from === "notion" || (!/^https?:\/\//i.test(u) && !!process.env.NOTION_TOKEN);
  const drime = drimeClient();
  const depth = arg(["--depth"]);
  let source: { getPageById(id: string): Promise<any>; getDatabase?(id: string): Promise<any> };
  let rootId: string;
  if (official) {
    if (!process.env.NOTION_TOKEN) throw new Error("migrate --from notion needs NOTION_TOKEN (your integration token).");
    source = new NotionSource(new NotionClient({ token: process.env.NOTION_TOKEN, version: process.env.NOTION_VERSION }));
    rootId = u.replace(/-/g, "").trim(); // accept id or dashed uuid
    process.stderr.write(`→ migrating Notion page tree (official API) → Drime (workspace ${drime.workspaceId})…\n`);
  } else {
    const ps = new NotionPublicSource(u);
    source = ps; rootId = ps.pageId;
    process.stderr.write(`→ migrating Notion page tree (public) → Drime (workspace ${drime.workspaceId})…\n`);
  }
  const res = await migrateTree(source, drime, rootId, {
    maxDepth: depth ? Number(depth) : undefined,
    manifestPath: arg(["--manifest", "--resume"]),
    log: (line) => process.stderr.write(line + "\n"),
  });
  process.stdout.write(`✓ migrated ${res.pages} page(s), ${res.databases} database(s), ${res.rows} row(s)\n  root: ${res.rootUrl}\n`);
  if (res.blocksIsolated) {
    process.stdout.write(`\nℹ ${res.blocksIsolated} block(s) were rejected by the host's security filter and replaced with a notice linking to the original; the rest of each page imported.\n`);
  }
  if (res.failures.length) {
    process.stdout.write(`\n⚠ ${res.failures.length} page(s) created but body not written:\n`);
    for (const f of res.failures) process.stdout.write(`  - ${f.title}  (drime ${f.drimeId}, notion ${f.sourceId})\n`);
  }
}

// --- .drime.json hub: both directions flow through this one envelope ---------

type DrimePortable = { version: number; note: { title: string; icon?: any; cover?: any }; content: any[] };

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function slugify(s: string): string {
  return (s || "page").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "page";
}

/** SOURCE -> .drime.json envelope. `from` auto-detects: a Drime UUID -> drime,
 *  anything else -> a published Notion URL. */
async function readEnvelope(locator: string, from?: string): Promise<DrimePortable> {
  const kind = from ?? (isUuid(locator) ? "drime" : "notion-public");
  if (kind === "drime") {
    const drime = drimeClient();
    const n = await drime.getNote(locator);
    let content: any[] = [];
    try { content = JSON.parse(n.content_json ?? "[]"); } catch { content = []; }
    const note: DrimePortable["note"] = { title: n.title || "Untitled" };
    if (n.icon) note.icon = n.icon;   // Drime objects {emoji|url} / {url|gradient}
    if (n.cover) note.cover = n.cover; // kept verbatim
    return { version: 1, note, content };
  }
  const source = new NotionPublicSource(locator);
  const page = await source.getPageById(source.pageId);
  return pageToDrimeJson(page) as DrimePortable;
}

/** .drime.json envelope -> TARGET. `to` is "drime" (default) or "notion". */
async function writeEnvelope(env: DrimePortable, to: string): Promise<WriteResult> {
  const content: any[] = env.content ?? [];
  const title = env?.note?.title || "Untitled";
  const icon: string | undefined = env?.note?.icon?.emoji ?? env?.note?.icon?.url;
  const cover: string | undefined = env?.note?.cover?.url;
  if (to === "notion") {
    const parent = arg(["--parent"]);
    if (!parent) throw new Error("--parent <notion parent page id> required for --to notion");
    const target = new NotionTarget(new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION }), parent);
    return target.writePage({ title, icon, cover, blocks: blockNoteDocToIR(content) });
  }
  const drime = drimeClient();
  // Re-host body images so expiring source (Notion S3) urls become permanent
  // Drime-hosted copies; icon/cover re-hosting is handled by writeContent.
  await rehostBodyImages(drime, content, new Map<string, string>());
  const note = await drime.createNote(title);
  await drime.writeContent(note.id, content, title, blocksPlain(content), { icon, cover });
  return { id: note.id, url: drime.pageUrl(note.id), title };
}

async function cmdExport() {
  // SOURCE -> .drime.json. Notion URL or a Drime page UUID (auto-detected).
  const locator = arg(["--url", "--page", "--id"]);
  if (!locator) throw new Error("export: --url <notion page url>   OR   --page <drime uuid> [--from drime]");
  const from = arg(["--from"]);
  process.stderr.write(`→ reading ${from ?? (isUuid(locator) ? "drime" : "notion")} → .drime.json…\n`);
  const env = await readEnvelope(locator, from);
  const out = arg(["--out", "-o"]) ?? `${slugify(env.note.title)}.drime.json`;
  await writeFile(out, JSON.stringify(env, null, 2));
  process.stdout.write(`✓ wrote ${out}\n  "${env.note.title}" — ${env.content.length} top-level block(s)${env.note.icon ? ", icon" : ""}${env.note.cover ? ", cover" : ""}\n`);
}

function blocksPlain(blocks: any[]): string {
  const out: string[] = [];
  const walk = (bs: any[]) => {
    for (const b of bs ?? []) {
      for (const c of b?.content ?? []) {
        if (typeof c?.text === "string") out.push(c.text);
        else if (Array.isArray(c?.content)) for (const l of c.content) if (typeof l?.text === "string") out.push(l.text);
      }
      if (Array.isArray(b?.children)) walk(b.children);
    }
  };
  walk(blocks);
  return out.join("\n");
}

async function cmdApply() {
  // .drime.json -> target page. --to drime (default) or notion.
  const file = arg(["--file", "-f"]);
  if (!file) throw new Error("apply: --file <page.drime.json> [--to drime|notion --parent <id>]");
  const to = arg(["--to"], "drime")!;
  const env = JSON.parse(await readFile(file, "utf8")) as DrimePortable;
  process.stderr.write(`→ applying "${env?.note?.title ?? "Untitled"}" → ${to}…\n`);
  const res = await writeEnvelope(env, to);
  process.stderr.write(formatFidelity(fidelityReport(env.content ?? [], to as any), to as any) + "\n");
  process.stdout.write(`✓ applied "${res.title}" → ${res.url}\n  ${(env.content ?? []).length} top-level block(s)\n`);
}

async function cmdMove() {
  // One-shot: SOURCE -> .drime.json (hub, saved) -> TARGET, in a single command.
  const locator = arg(["--url", "--page", "--id"]);
  if (!locator) throw new Error("move: <source> --to <drime|notion>\n  source: --url <notion url>   OR   --page <drime uuid>");
  const from = arg(["--from"]);
  const fromKind = from ?? (isUuid(locator) ? "drime" : "notion-public");
  const to = arg(["--to"], fromKind === "drime" ? "notion" : "drime")!;
  process.stderr.write(`→ ${fromKind} → .drime.json → ${to}…\n`);
  const env = await readEnvelope(locator, from);
  const hub = arg(["--out", "-o"]) ?? `${slugify(env.note.title)}.drime.json`;
  await writeFile(hub, JSON.stringify(env, null, 2));
  const res = await writeEnvelope(env, to);
  process.stderr.write(formatFidelity(fidelityReport(env.content ?? [], to as any), to as any) + "\n");
  process.stdout.write(`✓ ${fromKind} → ${to}: "${res.title}"\n  page: ${res.url}\n  hub:  ${hub}\n`);
}

async function cmdList() {
  const source = makeSource();
  if (!source.listPages) throw new Error(`${source.name} does not support listing`);
  const pages = await source.listPages();
  for (const p of pages) process.stdout.write(`${p.id}\t${p.title}\n`);
}

const HELP = `drime-notion — Notion <-> Drime Pages interop

Everything flows through one portable hub format: .drime.json

  Notion page ──export──▶ .drime.json ──apply──▶ Drime page
  Drime page  ──export──▶ .drime.json ──apply──▶ Notion page
                     (move = both steps at once)

Round-trip commands:
  drime-notion export <source>                         # source -> .drime.json
  drime-notion apply  --file <x.drime.json> [--to ...]  # .drime.json -> target
  drime-notion move   <source> --to <target>           # source -> .drime.json -> target

  <source> is auto-detected:  --url <notion page url>   OR   --page <drime uuid>
  <target> is  --to drime (default)  OR  --to notion --parent <notion parent id>

Examples:
  drime-notion export --url https://foo.notion.site/Page-abc...        # -> page.drime.json
  drime-notion export --page 8e68244b-...  -o backup.drime.json        # Drime -> .drime.json
  drime-notion apply  --file page.drime.json                           # -> Drime page
  drime-notion apply  --file page.drime.json --to notion --parent <ID> # -> Notion page
  drime-notion move   --url https://foo.notion.site/Page-abc... --to drime   # Notion -> Drime
  drime-notion move   --page <DRIME_UUID> --to notion --parent <ID>          # Drime -> Notion

Other commands:
  drime-notion migrate --url <published notion page url>        [--depth <n>]  # public tree + databases
  drime-notion migrate --from notion --page <notion page id>    [--depth <n>]  # PRIVATE workspace (NOTION_TOKEN)
    add --manifest <file.json> to any migrate to resume after a crash / skip done pages
  drime-notion import  --from <notion|notion-json|markdown|drime> ... --to <drime|notion>  # direct, no hub file
  drime-notion list    --from <notion|drime>

Config via .env: DRIME_API_TOKEN (Drime), NOTION_TOKEN (for --to notion / --from notion /
migrate --from notion). For a private workspace, add an integration at
notion.so/my-integrations, share the page with it, and use its token as NOTION_TOKEN.

Fidelity note: the .drime.json hub carries full page bodies (headings, lists, callouts,
columns, tables, code, equations, bookmarks, icon/cover). Databases + the sub-page tree
use 'migrate'. Columns/tables/equations/bookmarks now survive BOTH directions.
`;

async function main() {
  await loadEnv();
  const cmd = process.argv[2];
  try {
    if (cmd === "import") await cmdImport();
    else if (cmd === "migrate") await cmdMigrate();
    else if (cmd === "export") await cmdExport();
    else if (cmd === "apply") await cmdApply();
    else if (cmd === "move") await cmdMove();
    else if (cmd === "list") await cmdList();
    else process.stdout.write(HELP);
  } catch (e: any) {
    process.stderr.write(`✗ ${e?.message ?? e}\n`);
    process.exit(1);
  }
}

main();
