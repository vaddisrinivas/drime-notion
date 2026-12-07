// Live fidelity checks against real Drime + Notion (serial; every resource is
// tagged with RUN and cleaned up in `after`, even when a test fails).
// Run: node --env-file=.env --test --test-concurrency=1 "test/live/*.live.test.ts"
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  DrimeSource, NotionSource, NotionTarget, buildDatabaseOnNote, inlineDatabaseBlock, linkDrimeRelations, migrateTree,
  type IRDatabase, type IRBlock, type UploadedFile,
} from "../../packages/core/src/index.ts";
import { RUN, skipDrime, skipNotion, drime, notion, sandbox, trackDrimeNote, trackNotionPage, cleanup } from "./helpers.ts";

const uploadedFiles: (string | number)[] = [];
after(async () => {
  try { if (uploadedFiles.length) await drime().deleteFileEntries(uploadedFiles.splice(0)); }
  catch (e: any) { console.error("live cleanup (files):", e?.message); }
  await cleanup();
});

const PDF_URL = "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf";
const para = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });

const people = (): IRDatabase => ({
  title: `${RUN} People`, sourceId: "live-people",
  properties: [{ name: "Name", type: "text", isTitle: true }],
  rows: [{ title: "Ada", cells: {}, sourceId: "lp-ada" }, { title: "Bob", cells: {}, sourceId: "lp-bob" }],
});
const tasks = (): IRDatabase => ({
  title: `${RUN} Tasks`, sourceId: "live-tasks",
  properties: [
    { name: "Name", type: "text", isTitle: true },
    { name: "Stage", type: "select", sourceType: "status", options: [{ name: "Todo", color: "gray", group: "To-do" }, { name: "Doing", color: "blue", group: "In progress" }, { name: "Done", color: "green", group: "Complete" }] },
    { name: "Est", type: "number" },
    { name: "Due", type: "date" },
    { name: "Owner", type: "person" },
    { name: "Assignees", type: "relation", relationDbSourceId: "live-people" },
  ],
  rows: [
    { title: "Write spec", cells: { Stage: "Doing", Est: 3, Due: "2026-03-01", Owner: "Ada" }, relations: { Assignees: ["lp-ada", "lp-bob"] },
      body: [para("spec body"), { type: "to_do", checked: true, text: [{ text: "reviewed", bold: true }] }] },
    { title: "Ship", cells: { Stage: "Todo", Est: 1 } },
  ],
  views: [
    { name: "All", type: "grid", sorts: [{ property: "Est", direction: "desc" }], filters: [{ property: "Stage", operator: "is_any_of", value: ["Doing", "Todo"] }] },
    { name: "Board", type: "board", groupBy: "Stage" },
  ],
});

/** Build People + Tasks on one Drime note, link the relation, embed both. */
async function buildDrimeFixture(): Promise<{ noteId: string; peopleDb: string; tasksDb: string }> {
  const c = drime();
  const note = await c.createNote(`${RUN} fidelity source`);
  trackDrimeNote(note.id);
  const p = await buildDatabaseOnNote(c, note.id, people());
  const tk = tasks();
  const t = await buildDatabaseOnNote(c, note.id, tk);
  const rows = new Map([["lp-ada", p.rowIds[0]!], ["lp-bob", p.rowIds[1]!]]);
  const linked = await linkDrimeRelations(c, [{ db: tk, created: t }], (s) => (s === "live-people" ? p.dbId : undefined), (s) => rows.get(s));
  assert.equal(linked, 1);
  await c.writeContent(note.id, [
    { id: crypto.randomUUID(), type: "paragraph", props: {}, content: [{ type: "text", text: "Intro", styles: {} }], children: [] },
    inlineDatabaseBlock(t.dbId, t.viewId),
    inlineDatabaseBlock(p.dbId, p.viewId),
  ], `${RUN} fidelity source`, "Intro");
  return { noteId: note.id, peopleDb: p.dbId, tasksDb: t.dbId };
}

let fixture: Promise<{ noteId: string; peopleDb: string; tasksDb: string }> | undefined;
const getFixture = () => (fixture ??= buildDrimeFixture());

test("9 + 11 + 17: Drime database read back into IR (relation, status order, person tags, views, row bodies)", { skip: skipDrime, timeout: 180_000 }, async () => {
  const { tasksDb, peopleDb } = await getFixture();
  const db = await new DrimeSource(drime()).getDatabase(tasksDb);
  assert.equal(db.title, `${RUN} Tasks`);
  const prop = (n: string) => db.properties.find((p) => p.name === n)!;
  assert.equal(prop("Name").isTitle, true);
  assert.deepEqual(prop("Stage").options!.map((o) => o.name), ["Todo", "Doing", "Done"]);
  assert.equal(prop("Owner").type, "person");
  assert.equal(prop("Assignees").type, "relation");
  assert.equal(prop("Assignees").relationDbSourceId, peopleDb, "real Drime relation field");
  const spec = db.rows.find((r) => r.title === "Write spec")!;
  assert.equal(spec.cells.Stage, "Doing");
  assert.equal(spec.cells.Est, 3);
  assert.equal(spec.cells.Due, "2026-03-01");
  assert.equal(spec.cells.Owner, "Ada");
  assert.equal(spec.cells.Assignees, "Ada, Bob", "relation titles come back from Drime");
  assert.equal(spec.relations!.Assignees.length, 2);
  assert.deepEqual(spec.body!.map((b) => b.type), ["paragraph", "to_do"]);
  assert.equal(spec.body![1].text![0].bold, true);
  assert.deepEqual(db.views!.map((v) => [v.name, v.type]), [["All", "grid"], ["Board", "board"]]);
  assert.deepEqual(db.views![0].sorts, [{ property: "Est", direction: "desc" }]);
  assert.deepEqual(db.views![0].filters, [{ property: "Stage", operator: "is_any_of", value: ["Doing", "Todo"] }]);
  assert.equal(db.views![1].groupBy, "Stage");
});

test("8 + 11: Drime page with inline databases -> Notion page with inline databases, rows, bodies, relation", { skip: skipDrime || skipNotion, timeout: 300_000 }, async () => {
  const { noteId } = await getFixture();
  const page = await new DrimeSource(drime()).getPage(noteId);
  assert.deepEqual(page.blocks.map((b) => b.type), ["paragraph", "child_database", "child_database"]);
  const n = notion();
  const res = await new NotionTarget(n, sandbox()).writePage(page);
  trackNotionPage(res.id);
  const kids = await n.listChildren(res.id);
  assert.deepEqual(kids.map((b: any) => b.type), ["paragraph", "child_database", "child_database"]);
  const [tasksBlock, peopleBlock] = kids.filter((b: any) => b.type === "child_database");
  const def = await n.getDatabaseDef(tasksBlock.id);
  assert.equal(def.properties.Assignees.type, "relation");
  assert.equal(def.properties.Assignees.relation.database_id.replace(/-/g, ""), peopleBlock.id.replace(/-/g, ""));
  assert.equal(def.properties.Stage.type, "select");
  const rows = await n.queryDatabase(tasksBlock.id);
  const spec = rows.find((r: any) => r.properties.Name.title.map((x: any) => x.plain_text).join("") === "Write spec");
  assert.ok(spec, "row created");
  assert.equal(spec.properties.Stage.select.name, "Doing");
  assert.equal(spec.properties.Est.number, 3);
  assert.equal(spec.properties.Assignees.relation.length, 2);
  const body = await n.listChildren(spec.id);
  assert.deepEqual(body.map((b: any) => b.type), ["paragraph", "to_do"], "__row_note became the row body");
});

test("20: attachments (PDF) re-hosted into Drime as file blocks and files cells", { skip: skipDrime, timeout: 180_000 }, async () => {
  const c = drime();
  const uploads: UploadedFile[] = [];
  const db: IRDatabase = {
    title: `${RUN} Files`, sourceId: "live-files",
    properties: [{ name: "Name", type: "text", isTitle: true }, { name: "Doc", type: "files" }],
    rows: [{ title: "with pdf", cells: { Doc: [PDF_URL] } }],
  };
  const src = {
    async getPageById(id: string) {
      return { title: `${RUN} files`, blocks: [para("attachment below"), { type: "file", fileKind: "pdf", url: PDF_URL, name: "dummy.pdf", text: [{ text: "a pdf" }] }, { type: "child_database", database: structuredClone(db) }] as IRBlock[], sourceId: id };
    },
  };
  const res = await migrateTree(src, c, "files-root", { delayMs: 100, onUpload: (f) => { uploads.push(f); uploadedFiles.push(f.entryId); } });
  trackDrimeNote(res.rootId);
  assert.deepEqual(res.failures, []);
  const note = await c.getNote(res.rootId);
  const file = JSON.parse(note.content_json).find((b: any) => b.type === "file");
  assert.ok(file, "file block written");
  assert.match(file.props.url, /\/api\/v1\/file-entries\/\d+$/);
  assert.equal(file.props.name, "dummy.pdf");
  assert.ok(uploads.some((u) => u.mime === "application/pdf" && u.size > 1000), JSON.stringify(uploads));
  // the files cell: a stable public url is kept as-is (only expiring urls are copied)
  const dbEntry = Object.values(res.idMap).find((e) => e.kind === "database")!;
  const [row] = await c.listRows(dbEntry.targetId);
  const schema = await c.getDatabase(dbEntry.targetId);
  const docField = schema.fields.find((f: any) => f.name === "Doc");
  assert.equal(docField.type, "files");
  assert.equal(row.values[docField.id][0].url, PDF_URL);
  // forced copy through the generic uploader is retrievable from Drime
  const forced = await c.uploadFileFromUrl(PDF_URL);
  assert.ok(forced);
  uploadedFiles.push(forced!.entryId);
  const got = await fetch(forced!.url, { headers: { Authorization: `Bearer ${process.env.DRIME_API_TOKEN}` } });
  assert.equal(got.status, 200, "re-hosted file is retrievable from Drime");
  await got.body?.cancel();
});

test("15: Notion comments -> callouts (needs the read-comments capability)", { skip: skipNotion, timeout: 120_000 }, async (t) => {
  const n = notion();
  try { await n.listComments(sandbox()); }
  catch (e: any) {
    if (/\b403\b/.test(String(e?.message))) { t.skip("integration lacks the read-comments capability (Notion API 403: Insufficient permissions for this endpoint)"); return; }
    throw e;
  }
  const res = await new NotionTarget(n, sandbox()).writePage({ title: `${RUN} comments`, blocks: [para("commented page")] });
  trackNotionPage(res.id);
  try { await n.post("/comments", { parent: { page_id: res.id }, rich_text: [{ type: "text", text: { content: `${RUN} live comment` } }] }); }
  catch (e: any) { t.skip(`cannot create a comment to read back: ${String(e?.message).slice(0, 120)}`); return; }
  const page = await new NotionSource(n).getPage(res.id);
  const c = page.blocks.find((b) => b.type === "callout" && b.emoji === "💬");
  assert.ok(c, "comment callout appended");
  assert.match(c!.text!.map((r) => r.text).join(""), new RegExp(`${RUN} live comment`));
});
