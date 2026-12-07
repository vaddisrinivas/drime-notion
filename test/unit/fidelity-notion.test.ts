// Fidelity: Notion adapters against the stateful fake Notion API (offline),
// incl. Drime -> Notion with inline databases via the fake Drime.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DrimeClient, DrimeSource, NotionClient, NotionSource, NotionTarget, buildDatabaseOnNote, inlineDatabaseBlock,
  type IRBlock, type IRDatabase,
} from "../../packages/core/src/index.ts";
import { installFakeNotion } from "../support/fake-notion.ts";
import { installFakeDrime } from "../support/fake-drime.ts";

const notionClient = () => { const c = new NotionClient({ token: "secret" }); c.minIntervalMs = 0; return c; };
const drimeClient = () => new DrimeClient({ token: "t", retryBaseMs: 0 });
const para = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });

test("fake Notion enforces the API limits the writer must respect", async (t) => {
  const fake = installFakeNotion(); t.after(fake.restore);
  const c = notionClient();
  const root = fake.root();
  await assert.rejects(c.patch(`/blocks/${root}/children`, { children: Array.from({ length: 101 }, () => ({ type: "paragraph", paragraph: { rich_text: [] } })) }), /100/);
  const deep = { type: "bulleted_list_item", bulleted_list_item: { rich_text: [], children: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: [], children: [{ type: "paragraph", paragraph: { rich_text: [] } }] } }] } };
  await assert.rejects(c.patch(`/blocks/${root}/children`, { children: [deep] }), /nesting/);
  await assert.rejects(c.createDatabase(root, "x", { A: { rich_text: {} } }), /title/);
  // the depth-safe writer gets everything through
  const nested: IRBlock = { type: "bulleted_list_item", text: [{ text: "L1" }], children: [{ type: "bulleted_list_item", text: [{ text: "L2" }], children: [{ type: "bulleted_list_item", text: [{ text: "L3" }], children: [para("L4")] }] }] };
  const res = await new NotionTarget(c, root).writePage({ title: "Big", blocks: [nested, ...Array.from({ length: 230 }, (_, i) => para(`p${i}`))] });
  const tree = fake.tree(res.id);
  assert.equal(tree.length, 231);
  assert.equal(tree[0].children[0].children[0].children[0].text, "L4");
});

test("8/11: Drime page with inline databases -> Notion page with real inline databases, rows, bodies, relations", async (t) => {
  const notion = installFakeNotion();
  const drime = installFakeDrime({ passthrough: notion.handler });
  t.after(() => { drime.restore(); notion.restore(); });
  const dc = drimeClient();
  const note = await dc.createNote("Project");
  const people: IRDatabase = { title: "People", sourceId: "src-people", properties: [{ name: "Name", type: "text", isTitle: true }], rows: [{ title: "Ada", cells: {}, sourceId: "p-ada" }, { title: "Bob", cells: {}, sourceId: "p-bob" }] };
  const builtPeople = await buildDatabaseOnNote(dc, note.id, people);
  const tasks: IRDatabase = {
    title: "Tasks", sourceId: "src-tasks",
    properties: [
      { name: "Name", type: "text", isTitle: true },
      { name: "Stage", type: "select", options: [{ name: "Todo" }, { name: "Done" }] },
      { name: "Owner", type: "relation", relationDbSourceId: "src-people" },
    ],
    rows: [
      { title: "Write spec", cells: { Stage: "Done" }, relations: { Owner: ["p-ada", "p-bob"] }, body: [para("spec body"), { type: "to_do", checked: true, text: [{ text: "reviewed" }] }] },
      { title: "Ship", cells: { Stage: "Todo" } },
    ],
  };
  const builtTasks = await buildDatabaseOnNote(dc, note.id, tasks);
  // make the Drime relation real (as the migrator's end pass would)
  const rowMap = new Map([["p-ada", builtPeople.rowIds[0]!], ["p-bob", builtPeople.rowIds[1]!]]);
  const { linkDrimeRelations } = await import("../../packages/core/src/index.ts");
  await linkDrimeRelations(dc, [{ db: tasks, created: builtTasks }], (s) => (s === "src-people" ? builtPeople.dbId : undefined), (s) => rowMap.get(s));
  await dc.writeContent(note.id, [
    { id: "a", type: "paragraph", props: {}, content: [{ type: "text", text: "Intro", styles: {} }], children: [] },
    inlineDatabaseBlock(builtTasks.dbId, builtTasks.viewId),
    { id: "b", type: "paragraph", props: {}, content: [{ type: "text", text: "Between", styles: {} }], children: [] },
    inlineDatabaseBlock(builtPeople.dbId, builtPeople.viewId),
  ], "Project", "");

  const page = await new DrimeSource(dc).getPage(note.id);
  const root = notion.root();
  const res = await new NotionTarget(notionClient(), root).writePage(page);
  const tree = notion.tree(res.id);
  assert.deepEqual(tree.map((b) => b.type), ["paragraph", "child_database", "paragraph", "child_database"], "databases keep their position");
  const dbs = [...notion.dbs.values()];
  assert.deepEqual(dbs.map((d) => d.title[0].text.content), ["Tasks", "People"]);
  assert.ok(dbs.every((d) => d.is_inline));
  const [nTasks, nPeople] = dbs;
  assert.deepEqual(Object.keys(nTasks.properties["Owner"]), ["relation"], "relation column is a real Notion relation");
  assert.equal(nTasks.properties["Owner"].relation.database_id, nPeople.id);
  const taskRows = notion.rowsOf(nTasks.id);
  assert.deepEqual(taskRows.map((r) => notion.titleOf(r)), ["Write spec", "Ship"]);
  const spec = taskRows[0];
  assert.deepEqual(spec.properties.Stage, { select: { name: "Done" } });
  const peopleRows = notion.rowsOf(nPeople.id);
  assert.deepEqual(spec.properties.Owner.relation.map((r: any) => r.id), peopleRows.map((p) => p.id));
  const body = notion.tree(spec.id);
  assert.deepEqual(body.map((b) => [b.type, b.text]), [["paragraph", "spec body"], ["to_do", "reviewed"]], "__row_note became the row page body");
});

test("11: Notion -> Notion relations become real when both databases are migrated (incl. self-relation)", async (t) => {
  const fake = installFakeNotion(); t.after(fake.restore);
  const c = notionClient();
  const srcRoot = fake.root("Source");
  const B = await c.createDatabase(srcRoot, "B", { Name: { title: {} } });
  const b1 = await c.createDatabaseRow(B.id, { Name: { title: [{ type: "text", text: { content: "b one" } }] } });
  const A = await c.createDatabase(srcRoot, "A", { Name: { title: {} }, Rel: { relation: { database_id: B.id, single_property: {} } } });
  await c.patch(`/databases/${A.id}`, { properties: { Parent: { relation: { database_id: A.id, single_property: {} } } } });
  const a1 = await c.createDatabaseRow(A.id, { Name: { title: [{ type: "text", text: { content: "a one" } }] }, Rel: { relation: [{ id: b1.id }] } });
  await c.createDatabaseRow(A.id, { Name: { title: [{ type: "text", text: { content: "a two" } }] }, Parent: { relation: [{ id: a1.id }] } });

  const src = new NotionSource(c, { comments: false });
  const dbA = await src.getDatabase(A.id);
  assert.equal(dbA.rows.find((r) => r.title === "a one")!.cells.Rel, "b one", "relation ids resolved to titles");
  const dbB = await src.getDatabase(B.id);
  const dstRoot = fake.root("Dest");
  const target = new NotionTarget(c, dstRoot);
  const wA = await target.writeDatabase(dbA); // B unknown yet: Rel placeholder; Parent self-relation linked at once
  const nA = fake.dbs.get(wA.id)!;
  assert.deepEqual(Object.keys(nA.properties.Rel), ["rich_text"]);
  assert.deepEqual(Object.keys(nA.properties.Parent), ["relation"]);
  const wB = await target.writeDatabase(dbB); // links A.Rel now
  assert.deepEqual(Object.keys(nA.properties.Rel), ["relation"]);
  assert.equal(nA.properties.Rel.relation.database_id, wB.id);
  const rowsA = fake.rowsOf(wA.id);
  const one = rowsA.find((r) => fake.titleOf(r) === "a one")!;
  const two = rowsA.find((r) => fake.titleOf(r) === "a two")!;
  assert.deepEqual(one.properties.Rel.relation, [{ id: fake.rowsOf(wB.id)[0].id }]);
  assert.deepEqual(two.properties.Parent.relation, [{ id: one.id }]);
  assert.equal(await target.linkRelations(), 0, "idempotent");
});

test("15: comments -> one callout per discussion with author + time; 403 skipped gracefully", async (t) => {
  const seededComments: Record<string, any[]> = {};
  const fake = installFakeNotion({ users: { u1: "Ada" }, comments: seededComments });
  t.after(fake.restore);
  const c = notionClient();
  const pg = await new NotionTarget(c, fake.root()).writePage({ title: "Doc", blocks: [para("body")] });
  seededComments[pg.id] = [
    { id: "c1", discussion_id: "d1", created_time: "2026-02-01T10:00:00.000Z", created_by: { id: "u1" }, rich_text: [{ plain_text: "Looks good", annotations: {} }] },
    { id: "c2", discussion_id: "d1", created_time: "2026-02-01T11:30:00.000Z", created_by: { id: "u2" }, rich_text: [{ plain_text: "Agreed", annotations: {} }] },
    { id: "c3", discussion_id: "d2", created_time: "2026-02-02T09:00:00.000Z", created_by: { id: "u1" }, rich_text: [{ plain_text: "Typo here", annotations: {} }] },
  ];
  const page = await new NotionSource(c).getPage(pg.id);
  const callouts = page.blocks.filter((b) => b.type === "callout");
  assert.equal(callouts.length, 2);
  assert.equal(callouts[0].emoji, "💬");
  assert.equal(callouts[0].text![0].text, "Ada · Feb 1, 2026 10:00: ");
  assert.equal(callouts[0].text![1].text, "Looks good");
  assert.equal(callouts[0].children![0].text![0].text, "Notion user · Feb 1, 2026 11:30: ", "unknown user falls back");
  assert.equal(callouts[1].text![1].text, "Typo here");
  assert.equal(page.editedAt, undefined, "page editedAt left to the sync sides");

  // without the read-comments capability: page reads fine, no callouts, no retries
  fake.restore();
  const denied = installFakeNotion({ commentsStatus: 403 });
  t.after(denied.restore);
  const r5 = denied.root();
  const p5 = await new NotionTarget(c, r5).writePage({ title: "Doc", blocks: [para("body")] });
  const src = new NotionSource(c);
  const out = await src.getPage(p5.id);
  assert.deepEqual(out.blocks.map((b) => b.type), ["paragraph"]);
  assert.equal(src.commentsUnavailable, true);
  await src.getPage(p5.id);
  assert.equal(denied.log.filter((l) => l.path === "/comments").length, 1, "403 remembered");
});
