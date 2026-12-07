import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDbProps, irSchemaToNotion, irRowToNotion, notionDatabaseToIR, type IRDatabase } from "../../packages/core/src/index.ts";
import { loadJson } from "./helpers.ts";

const db: IRDatabase = {
  title: "All types",
  properties: [
    { name: "Task", type: "text", isTitle: true },
    { name: "Notes", type: "text" },
    { name: "N", type: "number" },
    { name: "Sel", type: "select", options: [{ name: "A", color: "weird-color" }] },
    { name: "Multi", type: "multi_select", options: [{ name: "x,y" }] },
    { name: "When", type: "date" },
    { name: "Ok", type: "checkbox" },
    { name: "U", type: "url" },
    { name: "E", type: "email" },
    { name: "Ph", type: "phone" },
    { name: "Who", type: "person" },
    { name: "Rel", type: "relation" },
    { name: "Roll", type: "rollup" },
  ],
  rows: [],
};

test("normalizeDbProps keeps an existing title", () => {
  const { props, titleName } = normalizeDbProps(db);
  assert.equal(titleName, "Task");
  assert.equal(props.length, db.properties.length);
});

test("normalizeDbProps synthesizes Name when no title (without mutating input)", () => {
  const noTitle: IRDatabase = { title: "x", properties: [{ name: "A", type: "text" }], rows: [] };
  const { props, titleName } = normalizeDbProps(noTitle);
  assert.equal(titleName, "Name");
  assert.deepEqual(props[0], { name: "Name", type: "text", isTitle: true });
  assert.equal(noTitle.properties.length, 1);
});

test("irSchemaToNotion: types; person/relation/rollup degrade to rich_text", () => {
  const { schema, titleName } = irSchemaToNotion(db);
  assert.equal(titleName, "Task");
  assert.deepEqual(schema, {
    Task: { title: {} },
    Notes: { rich_text: {} },
    N: { number: {} },
    Sel: { select: { options: [{ name: "A" }] } }, // colors omitted on purpose
    Multi: { multi_select: { options: [{ name: "x y" }] } }, // commas not allowed
    When: { date: {} },
    Ok: { checkbox: {} },
    U: { url: {} },
    E: { email: {} },
    Ph: { phone_number: {} },
    Who: { rich_text: {} },
    Rel: { rich_text: {} },
    Roll: { rich_text: {} },
  });
});

test("irRowToNotion: values by type, empties, skipped absent cells", () => {
  const out: any = irRowToNotion(db, { title: "Row 1", cells: {
    Notes: "hello", N: "42", Sel: "A", Multi: "a, b", When: "2026-12-07", Ok: 1 as any,
    U: "", E: null, Ph: "+1", Who: ["Ada", "Bob"], Rel: "r1",
  } });
  assert.deepEqual(out.Task, { title: [{ type: "text", text: { content: "Row 1" } }] });
  assert.deepEqual(out.Notes, { rich_text: [{ type: "text", text: { content: "hello" } }] });
  assert.deepEqual(out.N, { number: 42 });
  assert.deepEqual(out.Sel, { select: { name: "A" } });
  assert.deepEqual(out.Multi, { multi_select: [{ name: "a" }, { name: "b" }] });
  assert.deepEqual(out.When, { date: { start: "2026-12-07" } });
  assert.deepEqual(out.Ok, { checkbox: true });
  assert.deepEqual(out.U, { url: null });
  assert.deepEqual(out.E, { email: null });
  assert.deepEqual(out.Ph, { phone_number: "+1" });
  assert.deepEqual(out.Who, { rich_text: [{ type: "text", text: { content: "Ada, Bob" } }] });
  assert.equal("Roll" in out, false);
});

test("irRowToNotion: NaN number -> null, empty select -> null, untitled row", () => {
  const out: any = irRowToNotion(db, { title: "", cells: { N: "abc", Sel: "", Notes: "" } });
  assert.deepEqual(out.N, { number: null });
  assert.deepEqual(out.Sel, { select: null });
  assert.deepEqual(out.Notes, { rich_text: [] });
  assert.equal(out.Task.title[0].text.content, "Untitled");
});

test("sample database round-trips through IR -> Notion payloads", () => {
  const s = loadJson("samples/notion-database.json");
  const ir = notionDatabaseToIR(s.database, s.rows);
  const { schema } = irSchemaToNotion(ir);
  assert.deepEqual(Object.keys(schema), Object.keys(s.database.properties));
  const row: any = irRowToNotion(ir, ir.rows[0]);
  assert.deepEqual(row.Tags, { multi_select: [{ name: "research" }, { name: "backend" }] });
  assert.deepEqual(row.Done, { checkbox: true });
});
