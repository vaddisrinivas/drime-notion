// Sync sides: official Notion (mocked client), published Notion, Drime (fake API); sync-state store.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DrimeClient, officialNotionSide, publicNotionSide, drimeSide, stripChildEntities,
  normalizeSyncState, memorySyncStore, syncStatePath, manifestPathFor, type NotionClient,
} from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";

const rt = (s: string) => [{ type: "text", text: { content: s }, plain_text: s, annotations: {} }];

function mockNotion() {
  const calls: string[] = [];
  const pages: Record<string, any> = {
    p1: { id: "p1", object: "page", last_edited_time: "2026-02-01T10:00:00.000Z", properties: { title: { type: "title", title: rt("Page one") } } },
    gone: { id: "gone", archived: true, last_edited_time: "2026-02-01T10:00:00.000Z", properties: {} },
    trash: { id: "trash", in_trash: true, properties: {} },
  };
  const kids: Record<string, any[]> = {
    p1: [
      { id: "k1", type: "paragraph", has_children: false, paragraph: { rich_text: rt("old text") } },
      { id: "k2", type: "child_page", has_children: true, child_page: { title: "Sub" } },
      { id: "k3", type: "child_database", has_children: false, child_database: { title: "DB" } },
    ],
  };
  const client = {
    async getPage(id: string) {
      calls.push(`GET page ${id}`);
      if (!pages[id]) throw new Error(`Notion GET /pages/${id} -> 404: Could not find page`);
      return pages[id];
    },
    async getChildren(id: string) { calls.push(`GET children ${id}`); return structuredClone(kids[id] ?? []); },
    async listChildren(id: string) { calls.push(`LIST ${id}`); return structuredClone(kids[id] ?? []); },
    async call(method: string, path: string) { calls.push(`${method} ${path}`); return {}; },
    async patch(path: string, body: any) { calls.push(`PATCH ${path} ${JSON.stringify(body)}`); return {}; },
    async appendChildren(id: string, children: any[]) { calls.push(`APPEND ${id} ${children.map((c) => c.type).join(",")}`); return children.map((_, i) => ({ id: `new${i}` })); },
  };
  return { client: client as unknown as NotionClient, calls };
}

test("official side: read gives IR + editedAt; archived / in_trash / 404 read as deleted", async () => {
  const { client } = mockNotion();
  const side = officialNotionSide(client);
  const r = await side.read("p1");
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.page.title, "Page one");
  assert.equal(r.editedAt, "2026-02-01T10:00:00.000Z");
  assert.deepEqual(r.page.blocks.map((b) => b.type), ["paragraph", "child_page", "child_database"]);
  assert.equal((await side.read("gone")).status, "deleted");
  assert.equal((await side.read("trash")).status, "deleted");
  const missing = await side.read("nope");
  assert.equal(missing.status, "deleted");
  assert.match((missing as any).reason, /404/);
});

test("official side: replace archives body blocks but keeps sub-pages/databases, appends new body, patches title/icon", async () => {
  const { client, calls } = mockNotion();
  const side = officialNotionSide(client);
  await side.replace!("p1", {
    title: "New title", icon: "🔥",
    blocks: [
      { type: "paragraph", text: [{ text: "new text" }] },
      { type: "child_page", sourceId: "drime-note", text: [{ text: "Sub-page" }] }, // Drime link: must not be written
      { type: "to_do", checked: true, text: [{ text: "x" }] },
    ],
  });
  assert.ok(calls.includes("DELETE /blocks/k1"));
  assert.ok(!calls.some((c) => c === "DELETE /blocks/k2" || c === "DELETE /blocks/k3"), "sub-page + database kept");
  assert.ok(calls.includes("APPEND p1 paragraph,to_do"), calls.join("\n"));
  const patch = calls.find((c) => c.startsWith("PATCH /pages/p1"))!;
  assert.match(patch, /New title/);
  assert.match(patch, /"emoji":"🔥"/);
  await side.archive!("p1");
  assert.ok(calls.includes(`PATCH /pages/p1 {"archived":true}`));
});

test("public side: read-only; 404 reads as deleted, other errors throw", async () => {
  const side = publicNotionSide({ async getPageById(id: string) {
    if (id === "gone") throw new Error("loadPageChunk -> 404 (is the page published publicly?)");
    if (id === "boom") throw new Error("network down");
    return { title: "P", blocks: [] };
  } });
  assert.equal(side.writable, false);
  assert.equal(side.replace, undefined);
  assert.equal((await side.read("ok")).status, "ok");
  assert.equal((await side.read("gone")).status, "deleted");
  await assert.rejects(side.read("boom"), /network down/);
});

test("drime side: reads IR + updated_at; trashed (404) and deleted_at read as deleted; trash is idempotent", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const c = new DrimeClient({ token: "t", retryBaseMs: 0 });
  const side = drimeSide(c);
  const n = await c.createNote("N");
  await c.writeContent(n.id, [{ id: "1", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] }], "N", "hi", { icon: "📘" });
  (fake.notes.get(n.id) as any).updated_at = "2026-03-01T00:00:00.000000Z";
  const r = await side.read(n.id);
  assert.equal(r.status, "ok");
  if (r.status === "ok") {
    assert.equal(r.editedAt, "2026-03-01T00:00:00.000000Z");
    assert.equal(r.page.icon, "📘");
    assert.equal(r.page.blocks[0].text?.[0].text, "hi");
  }
  (fake.notes.get(n.id) as any).deleted_at = "2026-03-02T00:00:00Z";
  assert.equal((await side.read(n.id)).status, "deleted");
  delete (fake.notes.get(n.id) as any).deleted_at;
  await side.trash(n.id);
  assert.equal((await side.read(n.id)).status, "deleted");
  await side.trash(n.id); // already gone: no throw
});

test("sync state: normalize tolerates junk, paths follow the migrate convention", async () => {
  const s = normalizeSyncState({ pages: { "ab-cd": { notionHash: "x" }, bad: 3 } }, "root");
  assert.deepEqual(Object.keys(s.pages), ["abcd"]);
  assert.equal(s.rootSourceId, "root");
  assert.equal(normalizeSyncState(null).version, 1);
  assert.equal(syncStatePath("ab-cd", 7), ".drime-notion/sync/abcd-ws7.json");
  assert.equal(manifestPathFor("ab-cd", 0), ".drime-notion/manifests/abcd-ws0.json");
  const m = memorySyncStore();
  await m.save({ version: 1, pages: { a: { syncedAt: "t" } } });
  assert.deepEqual((await m.load()).pages, { a: { syncedAt: "t" } });
  assert.deepEqual(stripChildEntities([{ type: "toggle", children: [{ type: "child_page" }, { type: "divider" }] }, { type: "child_database" }]),
    [{ type: "toggle", children: [{ type: "divider" }] }]);
});
