import { test } from "node:test";
import assert from "node:assert/strict";
import { DrimeClient, writeRowBody, buildDatabaseOnNote, slug, personTagId, type IRBlock, type IRDatabase } from "../../packages/core/src/index.ts";
import { mockFetch } from "./helpers.ts";

const BASE = "https://drime.test/api";
const DB_PATH = "/api/v1/note-databases";
const body: IRBlock[] = [
  { type: "heading", level: 2, text: [{ text: "Row body" }] },
  { type: "image", url: "https://img.test/a.png" },
  { type: "toggle", text: [{ text: "t" }], children: [{ type: "image", url: "https://img.test/nested.png" }] },
];

test("DrimeClient requires a token and trims base", () => {
  assert.throws(() => new DrimeClient({ token: "" }), /token is required/);
  const c = new DrimeClient({ token: "t", base: `${BASE}/` });
  assert.equal(c.base, BASE);
  assert.equal(c.workspaceId, 0);
  assert.equal(c.pageUrl("n1"), "https://app.drime.cloud/dpages/n1");
});

test("writeRowBody PUTs __row_note as a JSON-string BlockNote doc (personal workspace)", async (t) => {
  const m = mockFetch(() => ({ row: { id: "r1" } }));
  t.after(m.restore);
  await writeRowBody(new DrimeClient({ token: "tok", base: BASE }), "db1", "r1", body);

  assert.equal(m.calls.length, 1);
  const [call] = m.calls;
  assert.equal(call.method, "POST");
  const u = new URL(call.url);
  assert.equal(u.pathname, `${DB_PATH}/db1/rows/r1`);
  assert.equal(u.searchParams.get("_method"), "PUT");
  assert.equal(u.searchParams.has("workspaceId"), false);
  assert.deepEqual(Object.keys(call.body), ["values"]);
  assert.deepEqual(Object.keys(call.body.values), ["__row_note"]);
  const raw = call.body.values.__row_note;
  assert.equal(typeof raw, "string");
  const doc = JSON.parse(raw);
  assert.ok(Array.isArray(doc));
  assert.deepEqual(doc.map((b: any) => b.type), ["heading", "image", "toggleListItem"]);
  assert.equal(doc[0].props.level, 2);
  assert.equal(doc[1].props.url, "https://img.test/a.png"); // default resolver keeps urls
});

test("writeRowBody re-hosts images (incl. nested) through resolveUrl", async (t) => {
  const m = mockFetch(() => ({}));
  t.after(m.restore);
  const seen: string[] = [];
  await writeRowBody(new DrimeClient({ token: "tok", base: BASE }), "db1", "r1", body, async (u) => { seen.push(u); return u.replace("img.test", "cdn.drime.test"); });
  assert.deepEqual(seen, ["https://img.test/a.png", "https://img.test/nested.png"]);
  const doc = JSON.parse(m.calls[0].body.values.__row_note);
  assert.equal(doc[1].props.url, "https://cdn.drime.test/a.png");
  assert.equal(doc[2].children[0].props.url, "https://cdn.drime.test/nested.png");
});

test("updateRow includes workspaceId when non-zero and sends auth header", async (t) => {
  const headers: any[] = [];
  const original = globalThis.fetch;
  const m = mockFetch(() => ({ row: { id: "r9" } }));
  const recording = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => { headers.push(init?.headers); return recording(i, init); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  const row = await new DrimeClient({ token: "tok", base: BASE, workspaceId: 42 }).updateRow("db1", "r9", { f1: "x" });
  assert.deepEqual(row, { id: "r9" }); // unwrapped from {row}
  const u = new URL(m.calls[0].url);
  assert.equal(u.searchParams.get("workspaceId"), "42");
  assert.equal(u.searchParams.get("_method"), "PUT");
  assert.deepEqual(m.calls[0].body, { values: { f1: "x" } });
  assert.equal(headers[0].Authorization, "Bearer tok");
});

test("non-retryable error surfaces status and message", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: "Unauthenticated." }), { status: 401 })) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(new DrimeClient({ token: "bad", base: BASE }).getNote("n1"), /401: Unauthenticated\./);
});

test("buildDatabaseOnNote: fields, coerced cells and __row_note for rows with body", async (t) => {
  // Stateful fake of the Drime note-databases API.
  const fields: any[] = [{ id: "f_title", name: "Title", is_primary: true }];
  const rows: any[] = [];
  const unexpected: string[] = [];
  const m = mockFetch((method, url, b) => {
    const p = url.pathname;
    if (method === "POST" && p === DB_PATH) return { database: { id: "db1" } };
    if (method === "GET" && p === `${DB_PATH}/db1`) return { database: { id: "db1" }, fields, views: [{ id: "v_grid" }] };
    if (method === "POST" && p === `${DB_PATH}/db1/fields`) { const f = { id: `f_${b.name}`, name: b.name, type: b.type }; fields.push(f); return { field: f }; }
    if (method === "POST" && p === `${DB_PATH}/db1/rows`) { const r = { id: `r${rows.length + 1}`, values: b.values }; rows.push(r); return { row: r }; }
    unexpected.push(`${method} ${p}`); // don't throw: the client would retry with backoff
    return {};
  });
  t.after(m.restore);

  const db: IRDatabase = {
    title: "Tasks",
    properties: [
      { name: "Name", type: "text", isTitle: true },
      { name: "Status", type: "select", options: [{ name: "In progress", color: "blue" }] },
      { name: "Tags", type: "multi_select", options: [{ name: "Back End" }] },
      { name: "Est", type: "number" },
      { name: "Owner", type: "person" },
    ],
    rows: [
      { title: "With body", cells: { Status: "In progress", Tags: ["Back End"], Est: 3, Owner: "Ada" },
        body: [{ type: "paragraph", text: [{ text: "row page text" }] }, { type: "image", url: "https://img.test/x.png" }] },
      { title: "No body", cells: { Status: null, Est: "nope" } },
    ],
  };
  const res = await buildDatabaseOnNote(new DrimeClient({ token: "tok", base: BASE }), "note1", db);
  assert.deepEqual(unexpected, []);
  assert.equal(res.dbId, "db1");
  assert.equal(res.viewId, "v_grid");
  // One created row id per source row, in order (feeds the shared ID map).
  assert.equal(res.rowIds.length, db.rows.length);
  assert.ok(res.rowIds.every((id) => typeof id === "string" && id.length > 0));
  assert.equal(res.fieldIds.Status, "f_Status");

  const create = m.calls[0];
  assert.deepEqual(create.body, { note_id: "note1", title: "Tasks", workspaceId: 0 });

  const fieldCalls = m.calls.filter((c) => c.url.endsWith("/fields")).map((c) => c.body);
  assert.deepEqual(fieldCalls.map((f) => [f.name, f.type]), [["Status", "select"], ["Tags", "multi_select"], ["Est", "number"], ["Owner", "person"]]);
  assert.deepEqual(fieldCalls[0].config, { options: [{ id: "in-progress", name: "In progress", color: "blue" }] });

  assert.equal(rows.length, 2);
  const v1 = rows[0].values;
  assert.equal(v1.f_title, "With body");
  assert.equal(v1.f_Status, "in-progress");
  assert.deepEqual(v1.f_Tags, ["back-end"]);
  assert.equal(v1.f_Est, 3);
  assert.deepEqual(v1.f_Owner, [{ id: personTagId("Ada"), name: "Ada" }]); // Drime person tags
  const doc = JSON.parse(v1.__row_note);
  assert.deepEqual(doc.map((b: any) => b.type), ["paragraph", "image"]);
  assert.equal(doc[0].content[0].text, "row page text");
  assert.equal(doc[1].props.url, "https://img.test/x.png"); // stable external url not re-hosted

  const v2 = rows[1].values;
  assert.equal("__row_note" in v2, false);
  assert.equal("f_Status" in v2, false); // null cells are omitted
  assert.equal("f_Est" in v2, false);    // Number("nope") || null -> omitted
});

test("slug", () => {
  assert.equal(slug("In Progress!"), "in-progress");
  assert.equal(slug(""), "opt");
  assert.equal(slug("***"), "opt");
});
