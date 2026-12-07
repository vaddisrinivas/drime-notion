// Core migration engine against a stateful fake Drime (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DrimeClient, migrateTree, memoryStore, type IRPage, type IRBlock } from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";

const para = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });
const child = (id: string, t: string): IRBlock => ({ type: "child_page", sourceId: id, text: [{ text: t }] });

function source(pages: Record<string, IRPage>, calls: string[] = []) {
  return {
    calls,
    async getPageById(id: string): Promise<IRPage> {
      calls.push(id);
      const p = pages[id];
      if (!p) throw new Error(`no page ${id}`);
      return structuredClone(p);
    },
  };
}
const client = () => new DrimeClient({ token: "t", retryBaseMs: 0 });
const fast = { delayMs: 0 };

const tree = (): Record<string, IRPage> => ({
  root: { title: "Root", blocks: [para("root text"), child("a", "A"), child("b", "B")] },
  a: { title: "A", blocks: [para("a text")] },
  b: { title: "B", blocks: [para("b text"), child("c", "C")] },
  c: { title: "C", blocks: [para("c text"), child("root", "Back to root")] }, // cycle
});

test("tree: shells in source order, subPage links, cycle terminates, verify ok", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const res = await migrateTree(source(tree()), client(), "root", { ...fast, concurrency: 4, verify: true });
  assert.equal(res.pages, 4);
  assert.deepEqual(res.failures, []);
  const root = [...fake.notes.values()].find((n) => n.title === "Root")!;
  assert.deepEqual(fake.childrenOf(root.id).map((n) => n.title), ["A", "B"]);
  const rootBody = fake.content(root.id);
  assert.ok(rootBody.some((b) => b.type === "subPage"), "child link became a native sub-page block");
  assert.ok(res.verify.length === 4 && res.verify.every((v) => v.ok));
  assert.equal(Object.values(res.idMap).filter((e) => e.kind === "page" && e.done).length, 4);
});

test("dry run touches nothing on Drime", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const res = await migrateTree(source(tree()), client(), "root", { ...fast, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(res.pages, 4);
  assert.equal(fake.notes.size, 0);
  assert.equal(fake.log.length, 0);
});

test("cancel, then resume from the same store: no duplicates", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const store = memoryStore();
  let pagesSeen = 0;
  const first = await migrateTree(source(tree()), client(), "root", {
    ...fast, store, isCancelled: () => pagesSeen >= 2,
    onEvent: (e) => { if (e.type === "page") pagesSeen++; },
  });
  assert.equal(first.cancelled, true);
  const second = await migrateTree(source(tree()), client(), "root", { ...fast, store });
  assert.equal(second.cancelled, false);
  const live = [...fake.notes.values()].filter((n) => !n.deleted);
  assert.equal(live.length, 4, "each source page maps to exactly one note");
  assert.ok(Object.values(store.data).every((e) => e.kind !== "page" || e.done));
});

test("incremental: unchanged pages skipped, changed page rewritten in place", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const store = memoryStore();
  const pages = tree();
  for (const p of Object.values(pages)) p.editedAt = "2026-01-01T00:00:00Z";
  await migrateTree(source(pages), client(), "root", { ...fast, store });
  const before = fake.notes.size;
  const again = await migrateTree(source(pages), client(), "root", { ...fast, store, incremental: true });
  assert.equal(again.skipped, 4); assert.equal(again.updated, 0);
  pages.a = { title: "A", editedAt: "2026-02-01T00:00:00Z", blocks: [para("a text EDITED")] };
  const third = await migrateTree(source(pages), client(), "root", { ...fast, store, incremental: true });
  assert.equal(third.updated, 1);
  assert.equal(fake.notes.size, before, "no new notes");
  const a = [...fake.notes.values()].find((n) => n.title === "A")!;
  assert.match(JSON.stringify(fake.content(a.id)), /a text EDITED/);
});

test("new sub-page under an unchanged parent is picked up by incremental", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const store = memoryStore();
  const pages = tree();
  for (const p of Object.values(pages)) p.editedAt = "2026-01-01T00:00:00Z";
  await migrateTree(source(pages), client(), "root", { ...fast, store });
  pages.a.blocks.push(child("d", "D"));
  pages.d = { title: "D", editedAt: "2026-01-01T00:00:00Z", blocks: [para("d text")] };
  const res = await migrateTree(source(pages), client(), "root", { ...fast, store, incremental: true });
  assert.equal(res.pages, 1);
  const a = [...fake.notes.values()].find((n) => n.title === "A")!;
  assert.deepEqual(fake.childrenOf(a.id).map((n) => n.title), ["D"]);
});

test("host filter: only the flagged block is replaced, rest imports", async (t) => {
  const fake = installFakeDrime({ wafPattern: /EVIL_SIGNATURE/ }); t.after(fake.restore);
  const pages = { root: { title: "Root", blocks: [para("fine 1"), para("EVIL_SIGNATURE here"), para("fine 2")] } };
  const res = await migrateTree(source(pages), client(), "root", { ...fast });
  assert.equal(res.blocksIsolated, 1);
  const root = [...fake.notes.values()][0];
  const body = JSON.stringify(fake.content(root.id));
  assert.match(body, /fine 1/); assert.match(body, /fine 2/);
  assert.doesNotMatch(body, /EVIL_SIGNATURE/);
  assert.match(body, /security filter/);
});

test("database page: rows + bodies created, rows recorded in the ID map", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const pages: Record<string, IRPage> = {
    root: {
      title: "Tasks", blocks: [],
      database: {
        title: "Tasks", sourceId: "db-src",
        properties: [{ name: "Name", type: "text", isTitle: true }, { name: "Done", type: "checkbox" }],
        rows: [
          { title: "One", cells: { Done: true }, sourceId: "row1", hasBody: true },
          { title: "Two", cells: { Done: false }, sourceId: "row2" },
        ],
      },
    },
    row1: { title: "One", blocks: [para("row one body")] },
  };
  const res = await migrateTree(source(pages), client(), "root", { ...fast });
  assert.equal(res.databases, 1); assert.equal(res.rows, 2); assert.equal(res.rowBodies, 1);
  const db = [...fake.dbs.values()][0];
  assert.equal(db.rows.length, 2);
  assert.match(String(db.rows[0].values.__row_note), /row one body/);
  assert.equal(db.rows[1].values.__row_note, undefined);
  assert.equal(res.idMap["db-src"].kind, "database");
  assert.equal(res.idMap.row1.targetId, db.rows[0].id);
  assert.equal(res.idMap.row1.dbId, db.id);
  // re-run does not rebuild the database
  const again = await migrateTree(source(pages), client(), "root", { ...fast, store: memoryStore(res.idMap) });
  assert.equal(again.databases, 0);
  assert.equal(fake.dbs.size, 1);
});

test("a failed body write is recorded and retried by the next run", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const store = memoryStore();
  const pages = { root: { title: "Root", blocks: [para("x")] } };
  // createNote ok, then the body PUT fails hard (500 is not retried by the client)
  const c = client();
  const orig = c.writeContent.bind(c);
  let fail = true;
  c.writeContent = async (...a: Parameters<typeof orig>) => { if (fail) throw new Error("Drime PUT -> 500: boom"); return orig(...a); };
  const first = await migrateTree(source(pages), c, "root", { ...fast, store });
  assert.equal(first.failures.length, 1);
  assert.match(String(store.data.root.error), /500/);
  fail = false;
  const second = await migrateTree(source(pages), c, "root", { ...fast, store });
  assert.equal(second.failures.length, 0);
  assert.equal(fake.notes.size, 1, "reused the same note");
  assert.equal(store.data.root.done, true);
  assert.equal(store.data.root.error, undefined);
});

test("blockNotePlain handles table blocks (tableContent rows)", async () => {
  const { blockNotePlain } = await import("../../packages/core/src/index.ts");
  const table = { type: "table", content: { type: "tableContent", rows: [
    { cells: [[{ type: "text", text: "h1" }], { type: "tableCell", content: [{ type: "text", text: "h2" }] }] },
  ] }, children: [] };
  assert.equal(blockNotePlain([{ type: "paragraph", content: [{ type: "text", text: "a" }] }, table]), "a\nh1\nh2");
});
