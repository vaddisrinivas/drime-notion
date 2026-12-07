// Offline facade test: the Notion-API surface (packages/cli/src/facade.ts) against the
// in-memory fake Drime. Live counterpart: test/live/facade.live.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../../packages/cli/src/facade.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { DrimeClient } from "../../packages/core/src/index.ts";

let drime: ReturnType<typeof installFakeDrime>;
const saved = { token: process.env.DRIME_API_TOKEN, ws: process.env.DRIME_WORKSPACE_ID, base: process.env.DRIME_BASE };

before(() => {
  drime = installFakeDrime();
  process.env.DRIME_API_TOKEN = "fake-token";
  delete process.env.DRIME_WORKSPACE_ID;
  delete process.env.DRIME_BASE;
});
after(() => {
  drime.restore();
  for (const [k, v] of [["DRIME_API_TOKEN", saved.token], ["DRIME_WORKSPACE_ID", saved.ws], ["DRIME_BASE", saved.base]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const rt = (t: string, a: Record<string, unknown> = {}) => ({ plain_text: t, text: { content: t }, annotations: a });

test("GET /v1/users/me returns a bot user", async () => {
  const r = await handle("GET", "/v1/users/me", {});
  assert.equal(r.status, 200);
  assert.equal(r.json.object, "user");
  assert.equal(r.json.type, "bot");
});

test("create page -> read page -> list blocks -> append -> search", async () => {
  const create = await handle("POST", "/v1/pages", {
    parent: { page_id: "root" },
    properties: { title: { title: [rt("Via Notion SDK facade")] } },
    children: [
      { object: "block", type: "heading_1", heading_1: { rich_text: [rt("Facade works")] } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [rt("A Notion "), rt("create-page", { code: true }), rt(" call.")] } },
      { object: "block", type: "to_do", to_do: { checked: true, rich_text: [rt("Round-trip blocks")] } },
    ],
  });
  assert.equal(create.status, 200);
  assert.equal(create.json.object, "page");
  const id = create.json.id as string;
  assert.ok(id);
  assert.ok(drime.notes.has(id), "note stored in fake Drime");

  const page = await handle("GET", `/v1/pages/${id}`, {});
  assert.equal(page.status, 200);
  assert.equal(page.json.properties.title.title[0].plain_text, "Via Notion SDK facade");

  const blocks = await handle("GET", `/v1/blocks/${id}/children`, {});
  assert.deepEqual(blocks.json.results.map((b: any) => b.type), ["heading_1", "paragraph", "to_do"]);
  assert.equal(blocks.json.results[2].to_do.checked, true);

  const patch = await handle("PATCH", `/v1/blocks/${id}/children`, {
    children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [rt("Appended via facade.")] } }],
  });
  assert.equal(patch.status, 200);
  const after2 = await handle("GET", `/v1/blocks/${id}/children`, {});
  assert.equal(after2.json.results.length, 4);
  const lastText = after2.json.results[3].paragraph.rich_text.map((r: any) => r.plain_text ?? r.text?.content ?? "").join("");
  assert.equal(lastText, "Appended via facade.");

  const hit = await handle("POST", "/v1/search", { query: "facade" });
  assert.ok(hit.json.results.some((p: any) => p.id === id));
  const miss = await handle("POST", "/v1/search", { query: "zzz-no-such-page" });
  assert.equal(miss.json.results.length, 0);
});

test("database: get schema, create row via parent.database_id, query rows", async () => {
  const client = new DrimeClient({ token: "fake-token" });
  const note = await client.createNote("DB host");
  const db = await client.createDatabase(note.id, "Tasks");
  const dbId = db.id ?? db.database?.id;

  const schema = await handle("GET", `/v1/databases/${dbId}`, {});
  assert.equal(schema.status, 200);
  assert.equal(schema.json.object, "database");
  assert.ok(Object.values(schema.json.properties).some((p: any) => p.type === "title"));

  const row = await handle("POST", "/v1/pages", {
    parent: { database_id: dbId },
    properties: { Name: { title: [rt("Row one")] } },
  });
  assert.equal(row.status, 200);
  assert.equal(row.json.parent.database_id, dbId);

  const q = await handle("POST", `/v1/databases/${dbId}/query`, {});
  assert.equal(q.json.results.length, 1);
  assert.equal(q.json.results[0].properties.title.title[0].plain_text, "Row one");
});

test("unknown route returns a Notion-shaped 404", async () => {
  const r = await handle("GET", "/v1/nope", {});
  assert.equal(r.status, 404);
  assert.equal(r.json.object, "error");
  assert.equal(r.json.code, "object_not_found");
});
