// `diff`: read-only plan, categories, block deltas, human + JSON rendering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DrimeClient, runSync, planSync, planSummary, memoryStore, memorySyncStore, drimeSide, type IRPage } from "../../packages/core/src/index.ts";
import { renderDiff } from "../../packages/cli/src/commands/diff.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { fakeNotionSide, para, child } from "../support/fake-notion-side.ts";

const tree = (): Record<string, IRPage> => ({
  root: { title: "Root", blocks: [para("r"), child("a", "A"), child("b", "B"), child("c", "C"), child("d", "D")] },
  a: { title: "A", blocks: [para("a")] },
  b: { title: "B", blocks: [para("b")] },
  c: { title: "C", blocks: [para("c")] },
  d: { title: "D", blocks: [para("d")] },
});

test("diff lists new / notion-changed / drime-changed / conflicting / deleted with block deltas, and writes nothing", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const notion = fakeNotionSide(tree());
  const drime = new DrimeClient({ token: "t", retryBaseMs: 0 });
  const store = memoryStore(), syncStore = memorySyncStore();
  await runSync({ rootSourceId: "root", notion: notion.side, drime, store, syncStore, delayMs: 0 });

  const drimeAppend = async (sid: string, text: string) => {
    const id = store.data[sid].targetId;
    const doc = fake.content(id);
    doc.push({ id: "x", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] });
    await drime.writeContent(id, doc, sid.toUpperCase(), text);
  };
  // a: Notion +2 blocks; b: Drime +1; c: both (conflict); d: deleted in Notion; e (+ nested f): new
  notion.edit("a", (p) => p.blocks.push(para("a2"), para("a3")));
  await drimeAppend("b", "b2");
  notion.edit("c", (p) => p.blocks.push(para("c2")));
  await drimeAppend("c", "c-drime");
  notion.pages.delete("d");
  notion.pages.set("e", { title: "E", blocks: [para("e"), child("f", "F")], sourceId: "e", editedAt: notion.tick() });
  notion.pages.set("f", { title: "F", blocks: [para("f")], sourceId: "f", editedAt: notion.tick() });
  notion.edit("root", (p) => { p.blocks = p.blocks.filter((b) => b.sourceId !== "d"); p.blocks.push(child("e", "E")); });

  fake.log.length = 0;
  const plan = await planSync({ rootSourceId: "root", idMap: store.data, state: syncStore.data, notion: notion.side, drime: drimeSide(drime), discoverDeep: true });
  assert.deepEqual(fake.log.filter((l) => l.method !== "GET"), [], "read-only");

  const s = planSummary(plan);
  assert.deepEqual(s.new.map((n) => n.title), ["E", "F"], "nested new pages found");
  assert.deepEqual(s.new.map((n) => n.blocks), [2, 1]);
  assert.deepEqual(s.notionChanged.map((p) => p.title).sort(), ["A", "Root"]);
  assert.deepEqual(s.drimeChanged.map((p) => p.title), ["B"]);
  assert.deepEqual(s.conflicts.map((p) => p.title), ["C"]);
  assert.deepEqual(s.deleted.map((p) => p.title), ["D"]);
  assert.equal(s.unchanged, 0);
  const a = s.notionChanged.find((p) => p.title === "A")!;
  assert.equal(a.notionDelta, 2);
  assert.equal(a.drimeDelta, 0);
  assert.equal(s.drimeChanged[0].drimeDelta, 1);
  assert.ok(!("notionPage" in a), "JSON summary carries no page bodies");
  JSON.stringify(s); // serializable

  const txt = renderDiff(plan);
  assert.match(txt, /^diff: 2 new, 2 changed in Notion, 1 changed in Drime, 1 conflicting, 1 deleted, 0 unchanged/);
  assert.match(txt, /new\s+E\s+\[notion 2\]/);
  assert.match(txt, /notion\s+A\s+\[notion 3 \(\+2\), drime 1\]/);
  assert.match(txt, /drime\s+B\s+\[notion 1, drime 2 \(\+1\)\]/);
  assert.match(txt, /conflict\s+C/);
  assert.match(txt, /deleted\s+D/);
});

test("diff before any migration says so", async () => {
  const notion = fakeNotionSide(tree());
  const plan = await planSync({ rootSourceId: "root", idMap: {}, state: { version: 1, pages: {} }, notion: notion.side, drime: { read: async () => ({ status: "deleted", reason: "" }), trash: async () => {} } });
  assert.equal(plan.rootMapped, false);
  assert.match(renderDiff(plan), /root not migrated yet/);
});
