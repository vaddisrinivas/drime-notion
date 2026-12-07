// End-to-end sync rules against the stateful fake Drime + an in-memory Notion side.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DrimeClient, runSync, migrateTree, memoryStore, memorySyncStore, publicNotionSide, syncSummaryLine,
  type SyncOptions, type IRPage,
} from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { fakeNotionSide, para, child } from "../support/fake-notion-side.ts";

const tree = (): Record<string, IRPage> => ({
  root: { title: "Root", blocks: [para("root text"), child("a", "A"), child("b", "B")] },
  a: { title: "A", blocks: [para("a text")] },
  b: { title: "B", blocks: [para("b text")] },
});

function setup(t: any, opts: { writable?: boolean } = {}) {
  const fake = installFakeDrime(); t.after(fake.restore);
  const notion = fakeNotionSide(tree(), opts);
  const drime = new DrimeClient({ token: "t", retryBaseMs: 0 });
  const store = memoryStore();
  const syncStore = memorySyncStore();
  const sync = (o: Partial<SyncOptions> = {}) => runSync({ rootSourceId: "root", notion: notion.side, drime, store, syncStore, delayMs: 0, ...o });
  const noteOf = (sid: string) => store.data[sid].targetId;
  const textOf = (sid: string) => JSON.stringify(fake.content(noteOf(sid)));
  /** Simulate a user edit in the Drime editor. */
  const drimeEdit = async (sid: string, text: string, at = "2026-06-01T00:00:00.000Z") => {
    const id = noteOf(sid);
    const doc = fake.content(id);
    doc.push({ id: "u1", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] });
    await drime.writeContent(id, doc, fake.notes.get(id)!.title, text);
    (fake.notes.get(id) as any).updated_at = at;
  };
  const puts = () => fake.log.filter((l) => l.method === "PUT" && /^\/v1\/notes\//.test(l.path)).map((l) => l.path.split("/").pop());
  return { fake, notion, drime, store, syncStore, sync, noteOf, textOf, drimeEdit, puts };
}

test("first sync migrates the tree; a second sync changes nothing", async (t) => {
  const s = setup(t);
  const r1 = await s.sync();
  assert.deepEqual(r1.created.map((x) => x.title).sort(), ["A", "B", "Root"]);
  assert.equal(s.fake.notes.size, 3);
  assert.ok(s.syncStore.data.pages.a?.notionHash && s.syncStore.data.pages.a?.drimeHash, "both sides hashed");
  s.fake.log.length = 0;
  const r2 = await s.sync();
  assert.equal(r2.unchanged, 3);
  assert.equal(r2.created.length + r2.updated.length + r2.pulled.length + r2.conflicts.length, 0);
  assert.deepEqual(s.puts(), [], "no Drime writes");
  assert.match(syncSummaryLine(r2), /0 created, 0 updated, 3 unchanged/);
});

test("Notion edit: only that page's Drime note is rewritten; real editedAt kept in the ID map", async (t) => {
  const s = setup(t);
  await s.sync();
  s.fake.log.length = 0;
  s.notion.edit("a", (p) => p.blocks.push(para("a NEW")));
  const r = await s.sync();
  assert.deepEqual(r.updated.map((x) => x.title), ["A"]);
  assert.equal(r.unchanged, 2);
  assert.deepEqual(s.puts(), [s.noteOf("a")], "exactly one note written");
  assert.match(s.textOf("a"), /a NEW/);
  assert.equal(s.store.data.a.sourceEditedAt, s.notion.pages.get("a")!.editedAt, "no synthetic editedAt left behind");
  const r2 = await s.sync();
  assert.equal(r2.unchanged, 3, "stable afterwards");
});

test("timestamp-only changes on either side are not changes (no false conflicts)", async (t) => {
  const s = setup(t);
  await s.sync();
  s.fake.log.length = 0;
  s.notion.touch("a");
  (s.fake.notes.get(s.noteOf("a")) as any).updated_at = "2027-01-01T00:00:00.000Z";
  const r = await s.sync({ twoWay: true });
  assert.equal(r.unchanged, 3);
  assert.equal(r.conflicts.length, 0);
  assert.deepEqual(s.puts(), []);
  assert.deepEqual(s.notion.calls.replaced, []);
});

test("Drime-only edit, one-way: reported, never overwritten, stays reported", async (t) => {
  const s = setup(t);
  await s.sync();
  await s.drimeEdit("b", "edited in drime");
  const r = await s.sync();
  assert.deepEqual(r.drimeChanged.map((x) => x.title), ["B"]);
  assert.deepEqual(s.notion.calls.replaced, []);
  assert.match(s.textOf("b"), /edited in drime/, "Drime edit intact");
  const r2 = await s.sync();
  assert.deepEqual(r2.drimeChanged.map((x) => x.title), ["B"], "still reported until resolved");
});

test("Drime-only edit, two-way: pulled into Notion; no ping-pong afterwards", async (t) => {
  const s = setup(t);
  await s.sync();
  s.fake.log.length = 0;
  await s.drimeEdit("b", "edited in drime");
  const r = await s.sync({ twoWay: true });
  assert.deepEqual(r.pulled.map((x) => x.title), ["B"]);
  assert.deepEqual(s.notion.calls.replaced, ["b"]);
  assert.ok(s.notion.pages.get("b")!.blocks.some((b) => b.text?.[0]?.text === "edited in drime"));
  const writesBefore = s.puts().length;
  const r2 = await s.sync({ twoWay: true });
  assert.equal(r2.unchanged, 3, JSON.stringify(r2.plan));
  assert.equal(s.puts().length, writesBefore, "pull did not echo back to Drime");
  assert.equal(s.notion.calls.replaced.length, 1);
});

test("Drime-side pull keeps Notion sub-pages and the root's children stay linked", async (t) => {
  const s = setup(t);
  await s.sync();
  await s.drimeEdit("root", "root edited in drime");
  const r = await s.sync({ twoWay: true });
  assert.deepEqual(r.pulled.map((x) => x.title), ["Root"]);
  const blocks = s.notion.pages.get("root")!.blocks;
  assert.equal(blocks.filter((b) => b.type === "child_page").length, 2, "child pages not archived / duplicated");
  assert.ok(blocks.some((b) => b.text?.[0]?.text === "root edited in drime"));
});

test("conflict: skip reports and touches nothing; resolution policies apply", async (t) => {
  const s = setup(t);
  await s.sync();
  s.notion.edit("a", (p) => p.blocks.push(para("notion side")));
  await s.drimeEdit("a", "drime side");
  s.fake.log.length = 0;
  const r = await s.sync({ twoWay: true });
  assert.deepEqual(r.conflicts.map((x) => x.title), ["A"]);
  assert.match(r.conflicts[0].reason!, /both/);
  assert.deepEqual(s.puts(), []);
  assert.deepEqual(s.notion.calls.replaced, []);
  assert.equal((await s.sync({ twoWay: true })).conflicts.length, 1, "conflict persists");

  // notion-wins: Drime gets Notion's version
  const rn = await s.sync({ twoWay: true, policy: "notion-wins" });
  assert.deepEqual(rn.updated.map((x) => x.title), ["A"]);
  assert.match(s.textOf("a"), /notion side/);
  assert.doesNotMatch(s.textOf("a"), /drime side/);
  assert.equal((await s.sync({ twoWay: true })).unchanged, 3);
});

test("conflict: drime-wins pulls; newest-wins follows the newer edit", async (t) => {
  const s = setup(t);
  await s.sync();
  s.notion.edit("a", (p) => p.blocks.push(para("notion side")));
  await s.drimeEdit("a", "drime side");
  const r = await s.sync({ twoWay: true, policy: "drime-wins" });
  assert.deepEqual(r.pulled.map((x) => x.title), ["A"]);
  assert.ok(s.notion.pages.get("a")!.blocks.some((b) => b.text?.[0]?.text === "drime side"));

  // newest-wins: Notion edited at clock+1min (2026-01-01...), Drime edit dated earlier -> Notion wins
  s.notion.edit("b", (p) => p.blocks.push(para("notion newer")));
  await s.drimeEdit("b", "drime older", "2025-01-01T00:00:00.000Z");
  const r2 = await s.sync({ twoWay: true, policy: "newest-wins" });
  assert.deepEqual(r2.updated.map((x) => x.title), ["B"]);
  assert.match(s.textOf("b"), /notion newer/);
  // ...and the other way round
  s.notion.edit("b", (p) => p.blocks.push(para("notion older")));
  await s.drimeEdit("b", "drime newer", "2030-01-01T00:00:00.000Z");
  const r3 = await s.sync({ twoWay: true, policy: "newest-wins" });
  assert.deepEqual(r3.pulled.map((x) => x.title), ["B"]);
});

test("new Notion sub-page is created and linked; its parent is updated", async (t) => {
  const s = setup(t);
  await s.sync();
  s.notion.pages.set("c", { title: "C", blocks: [para("c text")], sourceId: "c", editedAt: s.notion.tick() });
  s.notion.edit("b", (p) => p.blocks.push(child("c", "C")));
  const r = await s.sync();
  assert.deepEqual(r.created.map((x) => x.title), ["C"]);
  assert.deepEqual(r.updated.map((x) => x.title), ["B"]);
  const cNote = s.store.data.c.targetId;
  assert.equal(s.fake.notes.get(cNote)!.parent_id, s.noteOf("b"));
  assert.ok(s.fake.content(s.noteOf("b")).some((b: any) => b.type === "subPage" && b.props?.noteId === cNote));
  assert.ok(s.syncStore.data.pages.c?.drimeHash);
});

test("deleted in Notion: reported by default; --propagate-deletes trashes the Drime note", async (t) => {
  const s = setup(t);
  await s.sync();
  const aNote = s.noteOf("a");
  s.notion.pages.get("a")!.archived = true;
  s.notion.edit("root", (p) => { p.blocks = p.blocks.filter((b) => b.sourceId !== "a"); });
  const r = await s.sync();
  assert.deepEqual(r.deleted.reported.map((x) => x.title), ["A"]);
  assert.equal(s.fake.notes.get(aNote)!.deleted, undefined, "not trashed without the flag");
  const r2 = await s.sync({ propagateDeletes: true });
  assert.deepEqual(r2.deleted.trashedInDrime.map((x) => x.title), ["A"]);
  assert.equal(s.fake.notes.get(aNote)!.deleted, true);
  assert.equal(s.store.data.a, undefined, "forgotten from the ID map");
  assert.equal(s.syncStore.data.pages.a, undefined);
  const r3 = await s.sync();
  assert.equal(r3.deleted.reported.length + r3.deleted.trashedInDrime.length, 0);
});

test("deleted in Notion but edited in Drime: never trashed (conflict)", async (t) => {
  const s = setup(t);
  await s.sync();
  await s.drimeEdit("a", "keep me");
  s.notion.pages.delete("a");
  const r = await s.sync({ propagateDeletes: true });
  assert.deepEqual(r.conflicts.map((x) => x.title), ["A"]);
  assert.equal(s.fake.notes.get(s.noteOf("a"))!.deleted, undefined);
});

test("deleted in Drime: reported; two-way + --propagate-deletes archives the Notion page", async (t) => {
  const s = setup(t);
  await s.sync();
  await s.drime.deleteNote(s.noteOf("b"));
  const r = await s.sync({ twoWay: true });
  assert.deepEqual(r.deleted.reported.map((x) => x.title), ["B"]);
  assert.deepEqual(s.notion.calls.archived, []);
  const r1 = await s.sync({ propagateDeletes: true }); // one-way never archives Notion
  assert.deepEqual(r1.deleted.reported.map((x) => x.title), ["B"]);
  assert.deepEqual(s.notion.calls.archived, []);
  const r2 = await s.sync({ twoWay: true, propagateDeletes: true });
  assert.deepEqual(r2.deleted.archivedInNotion.map((x) => x.title), ["B"]);
  assert.deepEqual(s.notion.calls.archived, ["b"]);
  assert.equal(s.store.data.b, undefined);
  // the root still links "b" in this fake: the engine must not re-create it
  assert.equal([...s.fake.notes.values()].filter((n) => n.title === "B" && !n.deleted).length, 0);
  const r3 = await s.sync({ twoWay: true, propagateDeletes: true });
  assert.equal(r3.created.length, 0);
});

test("dry run: plans but writes nothing anywhere", async (t) => {
  const s = setup(t);
  await s.sync();
  s.notion.edit("a", (p) => p.blocks.push(para("x")));
  await s.drimeEdit("b", "y");
  const stateBefore = JSON.stringify(s.syncStore.data);
  const mapBefore = JSON.stringify(s.store.data);
  s.fake.log.length = 0;
  const r = await s.sync({ dryRun: true, twoWay: true });
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.updated.map((x) => x.title), ["A"]);
  assert.deepEqual(r.pulled.map((x) => x.title), ["B"]);
  assert.deepEqual(s.fake.log.filter((l) => l.method !== "GET"), []);
  assert.deepEqual(s.notion.calls.replaced, []);
  assert.equal(JSON.stringify(s.syncStore.data), stateBefore);
  assert.equal(JSON.stringify(s.store.data), mapBefore);
});

test("first sync after a plain migrate: baseline from the ID map (editedAt / write time)", async (t) => {
  const s = setup(t);
  // migrate (not sync): no sync state exists afterwards
  await migrateTree({ getPageById: (id) => s.notion.side.getPageById(id) }, s.drime, "root", { store: s.store, delayMs: 0 });
  assert.deepEqual(s.syncStore.data.pages, {});
  s.notion.edit("a", (p) => p.blocks.push(para("after migrate")));
  await s.drimeEdit("b", "drime after migrate", "2099-01-01T00:00:00.000Z");
  const r = await s.sync();
  assert.deepEqual(r.updated.map((x) => x.title), ["A"]);
  assert.deepEqual(r.drimeChanged.map((x) => x.title), ["B"]);
  assert.equal(r.unchanged, 1);
});

test("first sync after a migrate whose source recorded no editedAt: text mismatch => Notion changed", async (t) => {
  const s = setup(t);
  const noTimes = { getPageById: async (id: string) => { const p = await s.notion.side.getPageById(id); delete p.editedAt; return p; } };
  await migrateTree(noTimes, s.drime, "root", { store: s.store, delayMs: 0 });
  assert.equal(s.store.data.a.sourceEditedAt, undefined);
  s.notion.edit("a", (p) => p.blocks.push(para("edited before first sync")));
  const r = await s.sync();
  assert.deepEqual(r.updated.map((x) => x.title), ["A"]);
  assert.equal(r.unchanged, 2, "untouched pages match their Drime text (sub-page links ignored)");
  assert.match(s.textOf("a"), /edited before first sync/);
});

test("published (read-only) source: --two-way is ignored, Drime edits only reported", async (t) => {
  const s = setup(t);
  const ro = publicNotionSide({ getPageById: (id: string) => s.notion.side.getPageById(id) });
  await s.sync({ notion: ro });
  await s.drimeEdit("a", "d");
  const r = await s.sync({ notion: ro, twoWay: true });
  assert.equal(r.twoWay, false);
  assert.deepEqual(r.drimeChanged.map((x) => x.title), ["A"]);
});

test("cancelled before start: nothing written, reported as cancelled", async (t) => {
  const s = setup(t);
  await s.sync();
  s.notion.edit("a", (p) => p.blocks.push(para("x")));
  s.fake.log.length = 0;
  const r = await s.sync({ isCancelled: () => true });
  assert.equal(r.cancelled, true);
  assert.deepEqual(s.puts(), []);
});
