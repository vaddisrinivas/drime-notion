#!/usr/bin/env node
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  pagePlainText, pageToDrimeJson, blockNoteDocToIR,
  fidelityReport, formatFidelity,
  DrimeClient, DrimeTarget, DrimeSource,
  NotionClient, NotionSource, NotionTarget, NotionPublicSource,
  backfillRowBodies, drimeDbIdFrom, hydrateRowBodies, normalizeIdMap,
  type SourceAdapter, type TargetAdapter, type WriteResult, type IRDatabase,
} from "../../core/src/index.ts";
import { NotionJsonSource } from "./sources/notion-json.ts";
import { MarkdownSource } from "./sources/markdown.ts";
import { migrateTree, rehostBodyImages, fileStore } from "./migrate.ts";

import {
  loadEnv, arg, has, JSON_OUT, DRY, emit, info, drimeClient, notionClient, recordRun, progressBar, type Command,
} from "./context.ts";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
    if (DRY) { emit({ dryRun: true, kind: "database", title: db.title, properties: db.properties.length, rows: db.rows.length, target: target.name }, `(dry run) would create database "${db.title}" in ${target.name}\n`); return; }
    process.stderr.write(`→ writing to ${target.name}…\n`);
    const res = await target.writeDatabase(db);
    emit(res, `✓ ${res.title}\n  ${res.url}\n`);
    return;
  }

  process.stderr.write(`→ reading from ${source.name}…\n`);
  const page = await source.getPage(id);
  const blockCount = (function count(bs: any[]): number { return bs.reduce((n, b) => n + 1 + (b.children ? count(b.children) : 0), 0); })(page.blocks);
  process.stderr.write(`  "${page.title}"  (${blockCount} blocks, ${pagePlainText(page).length} chars)\n`);
  if (DRY) { emit({ dryRun: true, kind: "page", title: page.title, blocks: blockCount, target: target.name }, `(dry run) would create page "${page.title}" (${blockCount} blocks) in ${target.name}\n`); return; }
  process.stderr.write(`→ writing to ${target.name}…\n`);
  const res = await target.writePage(page);
  emit(res, `✓ ${res.title}\n  ${res.url}\n`);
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
  // Idempotent by default: progress lives in a per-root ID map, so a re-run
  // resumes instead of duplicating. --fresh starts over; --manifest overrides.
  let manifestPath = arg(["--manifest", "--resume"]);
  if (!manifestPath && !DRY) {
    await mkdir(".drime-notion/manifests", { recursive: true });
    manifestPath = `.drime-notion/manifests/${rootId.replace(/-/g, "")}-ws${drime.workspaceId}.json`;
    if (has("--fresh") && existsSync(manifestPath)) await writeFile(manifestPath, "{}");
  }
  if (DRY) info("(dry run — reading only, nothing will be written)");
  const bar = progressBar();
  const t0 = Date.now();
  const res = await migrateTree(source as any, drime, rootId, {
    maxDepth: depth ? Number(depth) : undefined,
    concurrency: Number(arg(["--concurrency", "-c"]) ?? 1),
    incremental: has("--incremental") || has("--sync"),
    verify: !has("--no-verify") && !DRY,
    dryRun: DRY,
    store: manifestPath ? fileStore(manifestPath) : undefined,
    onEvent: (e) => {
      const pad = "  ".repeat((e as any).depth ?? 0);
      if (e.type === "progress") { bar.update(e.done, e.discovered); return; }
      bar.clear();
      if (e.type === "page") info(`${pad}${e.action === "skip" ? "=" : e.action === "update" ? "↻" : "•"} ${e.title}`);
      else if (e.type === "database") info(`${pad}  ↳ database "${e.title}": ${e.rows} rows (${e.rowBodies} with bodies)`);
      else if (e.type === "log") info(`${pad}  ${e.line}`);
      else if (e.type === "warn") info(`${pad}  ⚠ ${e.line}`);
    },
  });
  bar.clear();
  const bad = res.verify.filter((v) => !v.ok);
  recordRun({ cmd: "migrate", source: official ? "notion" : "notion-public", root: rootId, dryRun: DRY, pages: res.pages, updated: res.updated, skipped: res.skipped, databases: res.databases, rows: res.rows, rowBodies: res.rowBodies, failures: res.failures.length, verifyMismatches: bad.length, ms: Date.now() - t0 });
  const { idMap, ...summary } = res;
  emit({ ...summary, manifest: manifestPath ?? null },
    `${DRY ? "(dry run) would migrate" : "✓ migrated"} ${res.pages} new page(s)${res.updated ? `, ${res.updated} updated` : ""}${res.skipped ? `, ${res.skipped} unchanged` : ""}, ${res.databases} database(s), ${res.rows} row(s) (${res.rowBodies} with page bodies)\n  root: ${res.rootUrl}\n${res.verify.length ? `  verified: ${res.verify.length - bad.length}/${res.verify.length} pages stored exactly as sent\n` : ""}${manifestPath ? `  id map: ${manifestPath}  (re-run resumes; --incremental re-syncs changed pages; undo: drime-notion rollback --manifest ${manifestPath})\n` : ""}`);
  if (JSON_OUT) return;
  if (res.blocksIsolated) {
    process.stdout.write(`\nℹ ${res.blocksIsolated} block(s) were rejected by the host's security filter and replaced with a notice linking to the original; the rest of each page imported.\n`);
  }
  if (res.failures.length) {
    process.stdout.write(`\n⚠ ${res.failures.length} page(s) created but body not written (re-run the same command to retry them):\n`);
    for (const f of res.failures) process.stdout.write(`  - ${f.title}  (drime ${f.drimeId}, notion ${f.sourceId})\n`);
    process.exitCode = 1;
  }
  if (bad.length) process.exitCode = 1;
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
  if (DRY) {
    const rep = fidelityReport(env.content ?? [], to as any);
    emit({ dryRun: true, title: env?.note?.title, blocks: (env.content ?? []).length, to, fidelity: rep }, `(dry run) would apply "${env?.note?.title ?? "Untitled"}" → ${to}\n${formatFidelity(rep, to as any)}\n`);
    return;
  }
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
  if (DRY) {
    const rep = fidelityReport(env.content ?? [], to as any);
    emit({ dryRun: true, title: env.note.title, blocks: env.content.length, to, hub, fidelity: rep }, `(dry run) would move "${env.note.title}" → ${to}  (hub saved: ${hub})\n${formatFidelity(rep, to as any)}\n`);
    return;
  }
  const res = await writeEnvelope(env, to);
  process.stderr.write(formatFidelity(fidelityReport(env.content ?? [], to as any), to as any) + "\n");
  process.stdout.write(`✓ ${fromKind} → ${to}: "${res.title}"\n  page: ${res.url}\n  hub:  ${hub}\n`);
}

async function cmdList() {
  const source = makeSource();
  if (!source.listPages) throw new Error(`${source.name} does not support listing`);
  const pages = await source.listPages();
  emit(pages, pages.map((p) => `${p.id}\t${p.title}`).join("\n") + "\n");
}

async function cmdBackfill() {
  // Add row page bodies to an EXISTING Drime database (e.g. one migrated before
  // bodies were carried), matching rows by title. Source: published URL or the
  // official API (--from notion --database <id>).
  const dbArg = arg(["--db", "--drime-db"]);
  if (!dbArg) throw new Error("backfill: --db <drime database id or dpages/db URL>  and  --url <published notion database>  OR  --from notion --database <notion db id>");
  const dbId = drimeDbIdFrom(dbArg);
  const drime = drimeClient();
  let src: IRDatabase | undefined;
  if (arg(["--from"]) === "notion") {
    const nid = arg(["--database", "--page"]);
    if (!nid) throw new Error("backfill --from notion needs --database <notion database id>");
    info("→ reading Notion database (official API, with row bodies)…");
    src = await new NotionSource(new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION })).getDatabase(nid);
  } else {
    const u = arg(["--url"]);
    if (!u) throw new Error("backfill: --url <published notion database page>");
    info("→ reading published Notion database…");
    const ps = new NotionPublicSource(u);
    const page = await ps.getPageById(ps.pageId);
    src = page.database ?? page.blocks.find((b) => b.type === "child_database")?.database;
    if (!src) throw new Error("that Notion page is not (and does not contain) a database");
    const n = await hydrateRowBodies(src, (id) => ps.getPageById(id), { pause: () => new Promise((r) => setTimeout(r, 200)) });
    info(`  ${src.rows.length} rows, ${n} with bodies`);
  }
  info(`→ ${DRY ? "planning" : "writing"} bodies into Drime database ${dbId}…`);
  const items = await backfillRowBodies(drime, dbId, src, { force: has("--force"), dryRun: DRY, log: info });
  const count = (a: string) => items.filter((i) => i.action === a).length;
  const summary = { written: count("written"), wouldWrite: count("write"), skippedHasBody: count("skip-has-body"), noBody: count("skip-no-body"), noMatch: count("no-match"), failed: count("failed") };
  const lines = items.map((i) => `  ${({ write: "→", written: "✓", "skip-has-body": "=", "skip-no-body": "·", "no-match": "?", failed: "✗" } as any)[i.action]} ${i.title}${i.blocks ? ` (${i.blocks} blocks)` : ""}${i.action === "no-match" ? "  — no Drime row with this title" : ""}${i.action === "skip-has-body" ? "  — already has a body (use --force)" : ""}${i.error ? "  — " + i.error : ""}`);
  emit({ dbId, dryRun: DRY, summary, items }, `${lines.join("\n")}\n${DRY ? "(dry run) would write" : "✓ wrote"} ${DRY ? summary.wouldWrite : summary.written} body(ies); ${summary.skippedHasBody} already had one, ${summary.noMatch} unmatched, ${summary.failed} failed\n`);
  if (summary.failed) process.exitCode = 1;
}

async function cmdRollback() {
  // Undo a migrate: move every note it created (listed in its manifest) to the
  // Drime trash. Children first. Trash is recoverable in Drime.
  const file = arg(["--manifest"]);
  if (!file) throw new Error("rollback: --manifest <.drime-notion/manifests/....json>  [--yes]");
  const manifest = normalizeIdMap(JSON.parse(readFileSync(file, "utf8")));
  // Notes only (databases + rows live on notes). Children were recorded after parents.
  const entries = Object.values(manifest).filter((e) => e.kind === "page").map((e) => ({ drimeId: e.targetId, title: e.title })).reverse();
  if (!has("--yes") || DRY) {
    emit({ dryRun: true, notes: entries }, `Would move ${entries.length} note(s) to the Drime trash:\n${entries.map((e) => `  - ${e.title}  (${e.drimeId})`).join("\n")}\nRe-run with --yes to do it.\n`);
    return;
  }
  const drime = drimeClient();
  let ok = 0; const failed: string[] = [];
  for (const e of entries) {
    try { await drime.deleteNote(e.drimeId); ok++; info(`  🗑 ${e.title}`); }
    catch (err: any) { failed.push(`${e.title}: ${err?.message ?? err}`); }
  }
  if (!failed.length) await writeFile(file, "{}");
  recordRun({ cmd: "rollback", manifest: file, trashed: ok, failed: failed.length });
  emit({ trashed: ok, failed }, `✓ moved ${ok} note(s) to the Drime trash${failed.length ? `; ${failed.length} failed:\n  ${failed.join("\n  ")}` : ""}\n`);
  if (failed.length) process.exitCode = 1;
}

async function cmdDoctor() {
  // Check config + connectivity without printing any secret.
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const major = Number(process.versions.node.split(".")[0]);
  add("node", major >= 22, `v${process.versions.node}${major >= 22 ? "" : " (need >= 22)"}`);
  add(".env", existsSync(".env"), existsSync(".env") ? "found" : "missing (run: drime-notion init)");
  const dt = process.env.DRIME_API_TOKEN;
  if (!dt) add("drime token", false, "DRIME_API_TOKEN not set");
  else {
    try { const c = drimeClient(); await c.me(); const n = await c.listNotes(); add("drime token", true, `ok — ${n.length} note(s) visible, workspace ${process.env.DRIME_WORKSPACE_ID ?? 0}`); }
    catch (e: any) { add("drime token", false, String(e?.message ?? e).slice(0, 160)); }
  }
  const nt = process.env.NOTION_TOKEN;
  if (!nt) add("notion token", false, "NOTION_TOKEN not set (only needed for private workspaces / --to notion)");
  else {
    try {
      const c = new NotionClient({ token: nt, version: process.env.NOTION_VERSION });
      const me = await c.me();
      const pages = await c.search("", "page");
      add("notion token", true, `ok — integration "${me?.name ?? me?.bot?.owner?.type ?? "?"}", ${pages.length} page(s) shared with it`);
    } catch (e: any) { add("notion token", false, String(e?.message ?? e).split("\n")[0].slice(0, 160)); }
  }
  emit({ ok: checks.every((c) => c.ok || c.name === "notion token"), checks },
    checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name.padEnd(13)} ${c.detail}`).join("\n") + "\n");
  if (checks.some((c) => !c.ok && c.name !== "notion token")) process.exitCode = 1;
}

async function cmdInit() {
  // Interactive .env setup. Existing values are kept unless replaced; secrets
  // are never echoed back.
  const cur: Record<string, string> = {};
  if (existsSync(".env")) for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line); if (m) cur[m[1]] = m[2];
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ask = async (key: string, prompt: string, secret = false, def = "") => {
    const has = cur[key] ? (secret ? " [set — Enter to keep]" : ` [${cur[key]}]`) : def ? ` [${def}]` : "";
    const v = (await rl.question(`${prompt}${has}: `)).trim();
    cur[key] = v || cur[key] || def;
  };
  process.stderr.write("drime-notion setup — values are saved to ./.env (git-ignored)\n\n");
  await ask("DRIME_API_TOKEN", "Drime API token (app.drime.cloud → Settings → Developers)", true);
  await ask("DRIME_WORKSPACE_ID", "Drime workspace id (0 = personal)", false, "0");
  await ask("DRIME_BASE", "Drime API base", false, "https://app.drime.cloud/api/v1");
  await ask("NOTION_TOKEN", "Notion integration token (optional; notion.so/my-integrations)", true);
  await ask("NOTION_VERSION", "Notion API version", false, "2022-06-28");
  rl.close();
  const body = Object.entries(cur).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  await writeFile(".env", body, { mode: 0o600 });
  for (const [k, v] of Object.entries(cur)) process.env[k] = v;
  process.stderr.write("\n✓ wrote .env — checking…\n");
  await cmdDoctor();
}

async function cmdStats() {
  // Local run history (.drime-notion/runs.jsonl). Nothing is ever uploaded.
  const f = ".drime-notion/runs.jsonl";
  const runs = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const by = (k: string) => runs.reduce((a: number, r: any) => a + (Number(r[k]) || 0), 0);
  const real = runs.filter((r: any) => !r.dryRun);
  const summary = {
    runs: runs.length, byCommand: runs.reduce((a: any, r: any) => ((a[r.cmd] = (a[r.cmd] ?? 0) + 1), a), {}),
    pagesCreated: real.reduce((a: number, r: any) => a + (Number(r.pages) || 0), 0), rowsCreated: by("rows"), failures: by("failures"),
    verifyMismatches: by("verifyMismatches"), last: runs.at(-1) ?? null,
  };
  emit({ ...summary, recent: runs.slice(-10) }, `${runs.length} run(s) recorded locally (${f})\n  by command: ${Object.entries(summary.byCommand).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}\n  pages created: ${summary.pagesCreated}, rows: ${summary.rowsCreated}, failures: ${summary.failures}, verify mismatches: ${summary.verifyMismatches}\n${runs.slice(-5).map((r: any) => `  ${r.at}  ${r.cmd}${r.dryRun ? " (dry)" : ""}  ${r.pages ?? r.written ?? ""}`).join("\n")}\n`);
}

/** Plugin commands: every ./commands/*.ts exporting `command: Command`. */
async function loadPlugins(): Promise<Map<string, Command>> {
  const out = new Map<string, Command>();
  const dir = fileURLToPath(new URL("./commands/", import.meta.url));
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")); } catch { return out; }
  for (const f of files.sort()) {
    const mod = await import(new URL(`./commands/${f}`, import.meta.url).href);
    const list: Command[] = mod.commands ?? (mod.command ? [mod.command] : []);
    for (const c of list) out.set(c.name, c);
  }
  return out;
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

Tree migration (sub-pages + databases + every row's page body):
  drime-notion migrate --url <published notion page url>        [--depth <n>]  # public, no token
  drime-notion migrate --from notion --page <notion page id>    [--depth <n>]  # PRIVATE workspace (NOTION_TOKEN)
    re-runs resume (manifest in .drime-notion/manifests/); --fresh starts over
  drime-notion rollback --manifest <file> [--yes]              # move everything a migrate created to the Drime trash

Fix an existing database:
  drime-notion backfill --db <drime db url|id> --url <published notion db>      # add missing row bodies
  drime-notion backfill --db <drime db url|id> --from notion --database <id>   # same, via NOTION_TOKEN
    --force overwrites rows that already have a body

Setup:
  drime-notion init     # interactive .env setup, then doctor
  drime-notion doctor   # check node, tokens, connectivity (no secrets printed)

Migrate flags: --concurrency <n> (default 1)  --incremental (re-sync changed pages)  --no-verify  --fresh

Global flags:  --dry-run (-n) read + plan, write nothing   --json machine-readable output   --no-history

Local history: drime-notion stats   (runs recorded in .drime-notion/runs.jsonl; never uploaded)

Other commands:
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
  loadEnv();
  const cmd = process.argv[2];
  const plugins = await loadPlugins();
  try {
    if (cmd && plugins.has(cmd)) { await plugins.get(cmd)!.run(); return; }
    if (cmd === "import") await cmdImport();
    else if (cmd === "migrate") await cmdMigrate();
    else if (cmd === "export") await cmdExport();
    else if (cmd === "apply") await cmdApply();
    else if (cmd === "move") await cmdMove();
    else if (cmd === "list") await cmdList();
    else if (cmd === "backfill") await cmdBackfill();
    else if (cmd === "rollback") await cmdRollback();
    else if (cmd === "doctor") await cmdDoctor();
    else if (cmd === "init") await cmdInit();
    else if (cmd === "stats") await cmdStats();
    else if (cmd === "retry-failed") await cmdMigrate(); // same command: the ID map makes re-runs retry unfinished pages
    else if (cmd === "--version" || cmd === "-v" || cmd === "version") process.stdout.write(`drime-notion ${JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version}\n`);
    else {
      process.stdout.write(HELP);
      if (plugins.size) process.stdout.write(`\nMore commands:\n${[...plugins.values()].map((c) => `  drime-notion ${c.name.padEnd(12)} ${c.summary}`).join("\n")}\n`);
    }
  } catch (e: any) {
    if (JSON_OUT) process.stdout.write(JSON.stringify({ error: String(e?.message ?? e) }) + "\n");
    else process.stderr.write(`✗ ${e?.message ?? e}\n`);
    process.exit(1);
  }
}

main();
