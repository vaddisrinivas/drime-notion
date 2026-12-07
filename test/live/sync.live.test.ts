// Live sync checks: Notion (official API, sandbox page) <-> Drime.
// Steps share one page tree and run in order. Run: npm run test:live
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  NotionSource, migrateTree, officialNotionSide, runSync, planSync, planSummary, drimeSide,
  type SyncOptions, type IdMap,
} from "../../packages/core/src/index.ts";
import { fileStore } from "../../packages/cli/src/migrate.ts";
import { syncFileStore } from "../../packages/cli/src/commands/sync.ts";
import { RUN, hasDrime, hasNotion, drime, notion, sandbox, trackDrimeNote, trackNotionPage, cleanup, readNotionTree } from "./helpers.ts";

const skip = hasDrime && hasNotion ? false : "needs DRIME_API_TOKEN + NOTION_TOKEN + NOTION_TEST_PARENT";
const CLI = fileURLToPath(new URL("../../packages/cli/src/cli.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "dn-sync-live-"));
const manifest = join(dir, "manifest.json");
const statePath = join(dir, "sync.json");
const store = fileStore(manifest);
const syncStore = syncFileStore(statePath);

after(async () => { await cleanup(); rmSync(dir, { recursive: true, force: true }); });

const ids = { root: "", a: "", b: "" };
const para = (s: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: s } }] } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function createPage(parent: string, title: string, text: string): Promise<string> {
  const j = await notion().post("/pages", {
    parent: { page_id: parent },
    properties: { title: { title: [{ text: { content: title } }] } },
    children: [para(text)],
  });
  return j.id;
}
const nid = (k: keyof typeof ids) => ids[k].replace(/-/g, "");
async function idMap(): Promise<IdMap> { return store.load(); }
async function noteOf(k: keyof typeof ids) { const m = await idMap(); return (m[ids[k]] ?? m[nid(k)]).targetId; }
async function trackAll() { for (const e of Object.values(await idMap())) if (e.kind === "page") trackDrimeNote(e.targetId); }
async function drimeText(k: keyof typeof ids) { return (await drime().getNote(await noteOf(k))).content_json as string; }
async function notionText(k: keyof typeof ids) { return JSON.stringify(await readNotionTree(ids[k])); }
async function drimeAppend(k: keyof typeof ids, text: string) {
  const c = drime();
  const id = await noteOf(k);
  const n = await c.getNote(id);
  const doc = JSON.parse(n.content_json ?? "[]");
  doc.push({ id: crypto.randomUUID(), type: "paragraph", props: { textColor: "default", backgroundColor: "default", textAlignment: "left" }, content: [{ type: "text", text, styles: {} }], children: [] });
  await c.writeContent(id, doc, n.title, text);
}
const sync = (o: Partial<SyncOptions> = {}) => runSync({
  rootSourceId: nid("root"), notion: officialNotionSide(notion()), drime: drime(), store, syncStore, delayMs: 150, ...o,
});
const titles = (xs: { title: string }[]) => xs.map((x) => x.title.replace(`${RUN} `, "")).sort();

test("setup: Notion tree under the sandbox, migrated with NotionSource", { skip, timeout: 240_000 }, async () => {
  ids.root = trackNotionPage(await createPage(sandbox(), `${RUN} sync root`, "root v1"));
  ids.a = await createPage(ids.root, `${RUN} A`, "a v1");
  ids.b = await createPage(ids.root, `${RUN} B`, "b v1");
  const res = await migrateTree(new NotionSource(notion()), drime(), nid("root"), { store, delayMs: 150 });
  await trackAll();
  assert.equal(res.failures.length, 0);
  assert.equal(Object.values(res.idMap).filter((e) => e.kind === "page").length, 3);
  assert.match(await drimeText("a"), /a v1/);
});

test("(a) Notion -> Drime: one Notion edit rewrites only that Drime note", { skip, timeout: 240_000 }, async () => {
  const c = drime();
  const before = { root: (await c.getNote(await noteOf("root"))).updated_at, b: (await c.getNote(await noteOf("b"))).updated_at };
  await sleep(1100); // Drime updated_at has 1s resolution
  await notion().appendChildren(ids.a, [para("a v2 from notion")]);
  const r = await sync();
  await trackAll();
  console.log("  (a)", JSON.stringify({ created: r.created.length, updated: titles(r.updated), unchanged: r.unchanged, conflicts: r.conflicts.length, failures: r.failures }));
  assert.deepEqual(titles(r.updated), ["A"]);
  assert.equal(r.unchanged, 2);
  assert.deepEqual(r.failures, []);
  assert.match(await drimeText("a"), /a v2 from notion/);
  assert.equal((await c.getNote(await noteOf("root"))).updated_at, before.root, "root note untouched");
  assert.equal((await c.getNote(await noteOf("b"))).updated_at, before.b, "B note untouched");
  const again = await sync();
  assert.equal(again.unchanged, 3, `stable after sync: ${JSON.stringify(again.plan)}`);
});

test("(b) Drime -> Notion: a Drime edit is pulled into the Notion page (two-way)", { skip, timeout: 240_000 }, async () => {
  await sleep(1100);
  await drimeAppend("b", "b edited in drime");
  const r = await sync({ twoWay: true });
  console.log("  (b)", JSON.stringify({ pulled: titles(r.pulled), updated: titles(r.updated), unchanged: r.unchanged, failures: r.failures }));
  assert.deepEqual(titles(r.pulled), ["B"]);
  assert.deepEqual(r.updated, []);
  assert.deepEqual(r.failures, []);
  const nt = await notionText("b");
  assert.match(nt, /b edited in drime/);
  assert.match(nt, /b v1/);
  const again = await sync({ twoWay: true });
  assert.equal(again.unchanged, 3, `no echo after pull: ${JSON.stringify(again.plan)}`);
});

test("(c) conflict: both sides edited -> skipped and reported, nothing overwritten", { skip, timeout: 240_000 }, async () => {
  await sleep(1100);
  await notion().appendChildren(ids.a, [para("a conflict notion")]);
  await drimeAppend("a", "a conflict drime");
  const r = await sync({ twoWay: true });
  console.log("  (c)", JSON.stringify({ conflicts: r.conflicts, unchanged: r.unchanged }));
  assert.deepEqual(titles(r.conflicts), ["A"]);
  assert.deepEqual(r.updated, []);
  assert.deepEqual(r.pulled, []);
  const d = await drimeText("a");
  assert.match(d, /a conflict drime/);
  assert.doesNotMatch(d, /a conflict notion/);
  assert.doesNotMatch(await notionText("a"), /a conflict drime/);
});

test("(d) diff (CLI --json) matches the in-process plan; read-only", { skip, timeout: 240_000 }, async () => {
  const plan = planSummary(await planSync({
    rootSourceId: nid("root"), idMap: await idMap(), state: await syncStore.load(),
    notion: officialNotionSide(notion()), drime: drimeSide(drime()), twoWay: true,
  }));
  const before = (await drime().getNote(await noteOf("a"))).updated_at;
  const out = execFileSync(process.execPath, [CLI, "diff", "--from", "notion", "--page", ids.root, "--two-way", "--json", "--manifest", manifest, "--state", statePath], { cwd: dir, env: process.env, encoding: "utf8" });
  const j = JSON.parse(out);
  console.log("  (d) diff:", JSON.stringify({ new: j.new.length, notionChanged: j.notionChanged.length, drimeChanged: j.drimeChanged.length, conflicts: titles(j.conflicts), deleted: j.deleted.length, unchanged: j.unchanged }));
  for (const k of ["notionChanged", "drimeChanged", "conflicts", "deleted"] as const) assert.deepEqual(titles(j[k]), titles(plan[k]), k);
  assert.equal(j.unchanged, plan.unchanged);
  assert.deepEqual(titles(j.conflicts), ["A"]);
  assert.equal(j.unchanged, 2);
  assert.ok(j.conflicts[0].notionDelta >= 1 && j.conflicts[0].drimeDelta >= 1, "block deltas reported");
  assert.equal((await drime().getNote(await noteOf("a"))).updated_at, before, "diff wrote nothing");
});

test("(e) CLI sync --watch resolves the conflict with notion-wins, then idles", { skip, timeout: 300_000 }, async () => {
  const out = execFileSync(process.execPath, [CLI, "sync", "--from", "notion", "--page", ids.root, "--two-way", "--on-conflict", "notion-wins",
    "--watch", "--interval", "1", "--max-cycles", "2", "--json", "--no-history", "--manifest", manifest, "--state", statePath], { cwd: dir, env: process.env, encoding: "utf8" });
  const cycles = out.trim().split("\n").map((l) => JSON.parse(l));
  console.log("  (e) watch:", cycles.map((c) => c.summary).join(" | "));
  assert.equal(cycles.length, 2);
  assert.equal(cycles[0].updated, 1);
  assert.equal(cycles[0].conflicts, 0);
  assert.equal(cycles[1].unchanged, 3);
  assert.equal(cycles[1].updated + cycles[1].pulled + cycles[1].conflicts, 0);
  const d = await drimeText("a");
  assert.match(d, /a conflict notion/);
  assert.doesNotMatch(d, /a conflict drime/);
});

test("(f) deletion: archived in Notion -> reported, then trashed in Drime with --propagate-deletes", { skip, timeout: 240_000 }, async () => {
  const bNote = await noteOf("b");
  await notion().patch(`/pages/${ids.b}`, { archived: true });
  const r = await sync();
  assert.deepEqual(titles(r.deleted.reported), ["B"]);
  assert.ok((await drime().getNote(bNote)).id, "still there without the flag");
  const r2 = await sync({ propagateDeletes: true });
  console.log("  (f)", JSON.stringify({ trashed: titles(r2.deleted.trashedInDrime), created: r2.created.length, failures: r2.failures }));
  assert.deepEqual(titles(r2.deleted.trashedInDrime), ["B"]);
  assert.equal(r2.created.length, 0);
  await assert.rejects(drime().getNote(bNote), /404/);
  assert.equal((await idMap())[ids.b], undefined);
});
