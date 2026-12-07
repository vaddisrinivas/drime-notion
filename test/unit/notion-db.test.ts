import { test } from "node:test";
import assert from "node:assert/strict";
import { notionDatabaseToIR, notionSchemaToIR, notionRowsToIR } from "../../packages/core/src/index.ts";
import { loadJson } from "./helpers.ts";

const sample = loadJson("samples/notion-database.json");
const db = notionDatabaseToIR(sample.database, sample.rows);

test("database metadata", () => {
  assert.equal(db.title, "Tasks — imported from Notion");
  assert.equal(db.icon, "✅");
  assert.equal(db.sourceId, "demo-db");
  assert.equal(db.rows.length, sample.rows.length);
});

test("property types and title prop", () => {
  const types = Object.fromEntries(db.properties.map((p) => [p.name, p.type]));
  assert.deepEqual(types, {
    Name: "text", Status: "select", Priority: "select", Tags: "multi_select",
    Estimate: "number", Done: "checkbox", Due: "date", Link: "url",
  });
  const titles = db.properties.filter((p) => p.isTitle);
  assert.deepEqual(titles.map((p) => p.name), ["Name"]);
});

test("option lists with colors", () => {
  const status = db.properties.find((p) => p.name === "Status")!;
  assert.deepEqual(status.options, [
    { name: "Todo", color: "gray" }, { name: "In progress", color: "blue" }, { name: "Done", color: "green" },
  ]);
  assert.deepEqual(db.properties.find((p) => p.name === "Tags")!.options!.map((o) => o.name), ["backend", "design", "research"]);
  assert.equal(db.properties.find((p) => p.name === "Estimate")!.options, undefined);
});

test("row cells (title excluded from cells)", () => {
  const r = db.rows[0];
  assert.equal(r.title, "Reverse-engineer Pages API");
  assert.equal("Name" in r.cells, false);
  assert.deepEqual(r.cells, {
    Status: "Done", Priority: "High", Tags: ["research", "backend"], Estimate: 5,
    Done: true, Due: "2026-12-01", Link: "https://docs.drime.cloud",
  });
  assert.equal(db.rows[1].cells.Done, false);
});

test("status/people/relation/formula/rollup/phone mapping", () => {
  const def = { properties: {
    T: { type: "title" }, S: { type: "status", status: { options: [{ name: "Open", color: "red" }] } },
    P: { type: "people" }, R: { type: "relation" }, F: { type: "formula" }, U: { type: "rollup" },
    Ph: { type: "phone_number" }, X: { type: "something_new" },
  } };
  const props = notionSchemaToIR(def);
  const types = Object.fromEntries(props.map((p) => [p.name, p.type]));
  assert.deepEqual(types, { T: "text", S: "select", P: "person", R: "relation", F: "text", U: "rollup", Ph: "phone", X: "text" });
  assert.deepEqual(props.find((p) => p.name === "S")!.options, [{ name: "Open", color: "red" }]);

  const [row] = notionRowsToIR(def, [{ properties: {
    T: { type: "title", title: [] },
    S: { type: "status", status: { name: "Open" } },
    P: { type: "people", people: [{ name: "Ada" }, { id: "u2" }] },
    R: { type: "relation", relation: [{ id: "r1" }, { id: "r2" }] },
    F: { type: "formula", formula: { number: 3 } },
    U: { type: "rollup", rollup: { number: 7 } },
    Ph: { type: "phone_number", phone_number: "+1" },
  } }]);
  assert.equal(row.title, "Untitled");
  assert.deepEqual(row.cells, { S: "Open", P: "Ada, u2", R: "r1, r2", F: 3, U: 7, Ph: "+1", X: null });
});

test("missing title falls back", () => {
  assert.equal(notionDatabaseToIR({ properties: {} }, []).title, "Imported database");
});
