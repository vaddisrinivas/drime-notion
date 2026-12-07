// Fidelity: Drime adapter against the stateful fake Drime (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DrimeClient, DrimeSource, buildDatabaseOnNote, linkDrimeRelations, personTagId, slug,
  type IRDatabase,
} from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { fileHost, FAKE_PDF as PDF } from "../support/file-host.ts";

const client = () => new DrimeClient({ token: "t", retryBaseMs: 0 });

test("9: DrimeSource.getDatabase reads fields, options, cells, row bodies, relations, views", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const c = client();
  const note = await c.createNote("Host");
  const target = await c.createDatabase(note.id, "Targets");
  const tPrimary = (await c.getDatabase(target.id)).fields[0].id;
  const tRow = await c.createRow(target.id, { [tPrimary]: "T1" });
  const d = await c.createDatabase(note.id, "Tasks");
  const primary = (await c.getDatabase(d.id)).fields[0].id;
  const sel = await c.createField(d.id, { name: "Stage", type: "select", config: { options: [{ id: "todo", name: "To do", color: "gray" }, { id: "done", name: "Done", color: "green" }] } });
  const tags = await c.createField(d.id, { name: "Tags", type: "multi_select", config: { options: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] } });
  const num = await c.createField(d.id, { name: "Est", type: "number" });
  const when = await c.createField(d.id, { name: "When", type: "date" });
  const who = await c.createField(d.id, { name: "Who", type: "person" });
  const docs = await c.createField(d.id, { name: "Docs", type: "files" });
  const rel = await c.createField(d.id, { name: "Rel", type: "relation", config: { database_id: target.id } });
  const ok = await c.createField(d.id, { name: "Ok", type: "checkbox" });
  const body = JSON.stringify([{ id: "x", type: "paragraph", props: {}, content: [{ type: "text", text: "row body", styles: { bold: true } }], children: [] }]);
  await c.createRow(d.id, {
    [primary]: "First", [sel.id]: "done", [tags.id]: ["a", "b"], [num.id]: 3, [when.id]: "2024-05-01",
    [who.id]: [{ id: "p_1", name: "Ada" }], [docs.id]: [{ url: "https://f.test/a.pdf", name: "a.pdf" }],
    [rel.id]: [{ id: tRow.id, title: "T1" }], [ok.id]: true, __row_note: body,
  });
  await c.createRow(d.id, { [primary]: "Second" });
  const view = (await c.getDatabase(d.id)).views[0];
  await c.updateView(d.id, view.id, { config: { filters: [{ field_id: sel.id, operator: "is_any_of", value: ["done"] }], filter_match: "or", sorts: [{ field_id: num.id, direction: "desc" }], group: { field_id: sel.id }, visible_fields: [primary, sel.id, num.id] } });
  await c.createView(d.id, "board", "Board");

  const db = await new DrimeSource(c).getDatabase(d.id);
  assert.equal(db.title, "Tasks");
  assert.equal(db.sourceId, d.id);
  assert.deepEqual(db.properties.map((p) => [p.name, p.type, !!p.isTitle]), [
    ["Name", "text", true], ["Stage", "select", false], ["Tags", "multi_select", false], ["Est", "number", false],
    ["When", "date", false], ["Who", "person", false], ["Docs", "files", false], ["Rel", "relation", false], ["Ok", "checkbox", false],
  ]);
  assert.deepEqual(db.properties[1].options, [{ name: "To do", color: "gray" }, { name: "Done", color: "green" }]);
  assert.equal(db.properties.find((p) => p.name === "Rel")!.relationDbSourceId, target.id);
  const [r1, r2] = db.rows;
  assert.equal(r1.title, "First");
  assert.deepEqual(r1.cells, { Stage: "Done", Tags: ["Alpha", "Beta"], Est: 3, When: "2024-05-01", Who: "Ada", Docs: ["https://f.test/a.pdf"], Rel: "T1", Ok: true });
  assert.deepEqual(r1.relations, { Rel: [tRow.id] });
  assert.deepEqual(r1.people, { Who: [{ name: "Ada", id: "p_1" }] });
  assert.equal(r1.body![0].text![0].text, "row body");
  assert.equal(r1.body![0].text![0].bold, true);
  assert.equal(r2.body, undefined);
  assert.equal(r2.cells.Ok, false);
  assert.equal(db.views!.length, 2);
  assert.deepEqual(db.views![0], {
    name: "Grid", type: "grid", filters: [{ property: "Stage", operator: "is_any_of", value: ["Done"] }], filterMatch: "or",
    sorts: [{ property: "Est", direction: "desc" }], groupBy: "Stage", hidden: ["Tags", "When", "Who", "Docs", "Rel", "Ok"],
  });
  assert.equal(db.views![1].type, "board");
});

test("7/8: DrimeSource.getPage resolves sub-page titles and hydrates inline databases", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const c = client();
  const parent = await c.createNote("Parent");
  const sub = await c.createNote("Real sub title", parent.id);
  const d = await c.createDatabase(parent.id, "Inline DB");
  const pf = (await c.getDatabase(d.id)).fields[0].id;
  await c.createRow(d.id, { [pf]: "row" });
  await c.writeContent(parent.id, [
    { id: "1", type: "subPage", props: { noteId: sub.id }, children: [] },
    { id: "2", type: "subPage", props: { noteId: "gone" }, children: [] },
    { id: "3", type: "inlineDatabase", props: { databaseId: d.id, defaultViewId: "" }, children: [] },
  ], "Parent", "");
  const page = await new DrimeSource(c).getPage(parent.id);
  assert.equal(page.blocks[0].text![0].text, "Real sub title");
  assert.equal(page.blocks[1].text![0].text, "Sub-page", "unresolvable sub-page keeps the generic label");
  const cdb = page.blocks[2];
  assert.equal(cdb.type, "child_database");
  assert.equal(cdb.database!.title, "Inline DB");
  assert.equal(cdb.database!.rows[0].title, "row");
  // opt-out keeps the old shape (no extra reads)
  const before = fake.log.length;
  const lean = await new DrimeSource(c, { databases: false, subPageTitles: false }).getPage(parent.id);
  assert.equal(fake.log.length - before, 1);
  assert.equal(lean.blocks[2].database, undefined);
});

test("20: uploadFileFromUrl re-hosts any file type, refuses HTML and oversize files", async (t) => {
  const fake = installFakeDrime({ passthrough: fileHost({
    "https://f.test/doc.pdf": { body: PDF, type: "application/pdf" },
    "https://f.test/expired.pdf": { body: "<!DOCTYPE html><p>expired</p>", type: "application/octet-stream" },
    "https://f.test/page": { body: "<html></html>", type: "text/html; charset=utf-8" },
    "https://f.test/big.zip": { body: new Uint8Array(2048), type: "application/zip", length: 2048 },
    "https://f.test/big-unknown.bin": { body: new Uint8Array(4096), type: "application/octet-stream" },
  }) });
  t.after(fake.restore);
  const c = client();
  const up = await c.uploadFileFromUrl("https://f.test/doc.pdf");
  assert.ok(up);
  assert.equal(up!.name, "doc.pdf");
  assert.equal(up!.size, PDF.byteLength);
  assert.equal(up!.url, `https://app.drime.cloud/api/v1/file-entries/${up!.entryId}`);
  assert.equal(await c.uploadFileFromUrl("https://f.test/expired.pdf"), null, "HTML body sniffed");
  assert.equal(await c.uploadFileFromUrl("https://f.test/page"), null, "text/html refused");
  assert.equal(await c.uploadFileFromUrl("https://f.test/big.zip", { maxBytes: 1024 }), null, "content-length over cap");
  assert.equal(await c.uploadFileFromUrl("https://f.test/big-unknown.bin", { maxBytes: 1024 }), null, "streamed size over cap");
  assert.equal(await c.uploadFileFromUrl("https://f.test/missing.pdf"), null);
  // the image uploader still refuses non-images (unchanged)
  assert.equal(await c.uploadImageFromUrl("https://f.test/doc.pdf"), null);
  // resolveFileUrl: stable urls kept unless forced; failures fall back to the source url
  assert.equal(await c.resolveFileUrl("https://f.test/doc.pdf"), "https://f.test/doc.pdf");
  assert.match(await c.resolveFileUrl("https://f.test/doc.pdf", undefined, { force: true }), /file-entries\/\d+$/);
  assert.equal(await c.resolveFileUrl("https://f.test/page", undefined, { force: true }), "https://f.test/page");
  await c.deleteFileEntries([up!.entryId]);
  assert.deepEqual(fake.deletedFiles, [String(up!.entryId)]);
});

test("13/17-19/20: buildDatabaseOnNote — person tags (members by email), status order, files, views", async (t) => {
  const fake = installFakeDrime({
    members: [{ id: 7, name: "Ada L. (Drime)", email: "ada@x.test" }],
    passthrough: fileHost({ "https://s3.amazonaws.com/b/a.pdf?X-Amz-Signature=1": { body: PDF, type: "application/pdf" } }),
  });
  t.after(fake.restore);
  const c = client();
  const note = await c.createNote("Host");
  const db: IRDatabase = {
    title: "Tasks",
    properties: [
      { name: "Name", type: "text", isTitle: true },
      { name: "Stage", type: "select", sourceType: "status", options: [{ name: "Not started", color: "default", group: "To-do" }, { name: "Doing", color: "blue_background", group: "In progress" }, { name: "Done", color: "green", group: "Complete" }] },
      { name: "Owner", type: "person" },
      { name: "Docs", type: "files" },
      { name: "Est", type: "number" },
      { name: "Due", type: "date" },
      { name: "Score", type: "number", computed: "formula" },
    ],
    rows: [
      { title: "A", cells: { Stage: "Doing", Owner: "Ada, Bob", Docs: ["https://s3.amazonaws.com/b/a.pdf?X-Amz-Signature=1"], Est: 2, Due: "2024-01-01", Score: 4 },
        people: { Owner: [{ name: "Ada", email: "ADA@x.test" }, { name: "Bob" }] } },
      { title: "B", cells: { Stage: "Done", Owner: "Cy" } },
    ],
    views: [
      { name: "All", type: "grid", sorts: [{ property: "Est", direction: "desc" }], hidden: ["Docs"], filters: [{ property: "Stage", operator: "is_any_of", value: ["Doing", "Done"] }, { property: "Nope", operator: "equals", value: "x" }] },
      { name: "By stage", type: "board", groupBy: "Stage" },
      { name: "Due", type: "calendar", filters: [{ property: "Due", operator: "after", value: "2023-12-31" }] },
    ],
  };
  const uploads: string[] = [];
  const res = await buildDatabaseOnNote(c, note.id, db, { onUpload: (f) => uploads.push(f.name) });
  const d = fake.dbs.get(res.dbId)!;
  const f = (n: string) => d.fields.find((x) => x.name === n)!;
  assert.equal(f("Owner").type, "person");
  assert.deepEqual(f("Stage").config.options.map((o: any) => [o.id, o.color]), [["not-started", "default"], ["doing", "blue"], ["done", "green"]]);
  assert.equal(f("Score").type, "number", "formula snapshot stored as a number column");
  const [a, b] = d.rows;
  assert.deepEqual(a.values[f("Owner").id], [{ id: personTagId("Ada L. (Drime)"), name: "Ada L. (Drime)" }, { id: personTagId("Bob"), name: "Bob" }]);
  assert.deepEqual(b.values[f("Owner").id], [{ id: personTagId("Cy"), name: "Cy" }]);
  assert.match(a.values[f("Docs").id][0].url, /file-entries\/\d+$/, "expiring file re-hosted (generic uploader)");
  assert.equal(a.values[f("Docs").id][0].name, "a.pdf");
  assert.deepEqual(uploads, ["a.pdf"]);
  // views
  assert.equal(res.viewIds!.length, 3);
  assert.equal(res.viewId, res.viewIds![0]);
  const [all, board, cal] = res.viewIds!.map((id) => d.views.find((v) => v.id === id)!);
  assert.equal(all.type, "grid"); assert.equal(all.name, "All");
  assert.equal(all.id, d.views[0].id, "first grid view reuses the default grid");
  assert.deepEqual(all.config.sorts, [{ field_id: f("Est").id, direction: "desc" }]);
  assert.deepEqual(all.config.filters, [{ field_id: f("Stage").id, operator: "is_any_of", value: [slug("Doing"), slug("Done")] }]);
  assert.ok(!all.config.visible_fields.includes(f("Docs").id) && all.config.visible_fields.includes(f("Est").id));
  assert.equal(board.type, "board");
  assert.equal(board.config.board_group_field, f("Stage").id);
  assert.deepEqual(board.config.group, { field_id: f("Stage").id });
  assert.equal(cal.config.calendar_date_field, f("Due").id);
  assert.deepEqual(cal.config.filters[0].value, { mode: "exact", date: "2023-12-31" });
  // round trip through DrimeSource keeps the views
  const back = await new DrimeSource(c).getDatabase(res.dbId);
  assert.deepEqual(back.views!.map((v) => [v.name, v.type, v.groupBy ?? null]), [["All", "grid", null], ["By stage", "board", "Stage"], ["Due", "calendar", null]]);
  assert.deepEqual(back.views![0].filters, [{ property: "Stage", operator: "is_any_of", value: ["Doing", "Done"] }]);
  assert.deepEqual(back.views![0].hidden, ["Docs"]);
});

test("11: linkDrimeRelations converts the column and writes target row ids; unknown targets stay text", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const c = client();
  const note = await c.createNote("Host");
  const B: IRDatabase = { title: "B", sourceId: "src-b", properties: [{ name: "Name", type: "text", isTitle: true }], rows: [{ title: "b1", cells: {}, sourceId: "sb1" }, { title: "b2", cells: {}, sourceId: "sb2" }] };
  const A: IRDatabase = {
    title: "A", sourceId: "src-a",
    properties: [{ name: "Name", type: "text", isTitle: true }, { name: "Rel", type: "relation", relationDbSourceId: "src-b" }, { name: "Ext", type: "relation", relationDbSourceId: "elsewhere" }],
    rows: [{ title: "a1", cells: { Rel: "b1, b2", Ext: "Outside" }, relations: { Rel: ["sb1", "sb2"], Ext: ["x"] } }, { title: "a2", cells: { Rel: null } }],
  };
  const cb = await buildDatabaseOnNote(c, note.id, B);
  const ca = await buildDatabaseOnNote(c, note.id, A);
  const dA = fake.dbs.get(ca.dbId)!;
  assert.equal(dA.fields.find((f) => f.name === "Rel")!.type, "text", "created as text first");
  const rows = new Map([["sb1", cb.rowIds[0]!], ["sb2", cb.rowIds[1]!]]);
  const linked = await linkDrimeRelations(c, [{ db: A, created: ca }], (s) => (s === "src-b" ? cb.dbId : undefined), (s) => rows.get(s));
  assert.equal(linked, 1);
  const rel = dA.fields.find((f) => f.name === "Rel")!;
  assert.deepEqual([rel.type, rel.config], ["relation", { database_id: cb.dbId }]);
  assert.deepEqual(dA.rows[0].values[rel.id], [cb.rowIds[0], cb.rowIds[1]]);
  assert.deepEqual(dA.rows[1].values[rel.id], [], "rows without relations are cleared, not left with text");
  const ext = dA.fields.find((f) => f.name === "Ext")!;
  assert.equal(ext.type, "text");
  assert.equal(dA.rows[0].values[ext.id], "Outside");
});
