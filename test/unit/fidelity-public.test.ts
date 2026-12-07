// Fidelity: the public (published-page) Notion source on a synthetic
// recordMap: views, status groups, relations, people, mentions, synced
// blocks, attachments, editedAt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NotionPublicSource, plainText } from "../../packages/core/src/index.ts";

const ORIGIN = "https://acme.notion.site";
const ROOT = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "aaaaaaaa-0000-4000-8000-000000000002";
const COLL = "cccccccc-0000-4000-8000-000000000001";
const V1 = "dddddddd-0000-4000-8000-000000000001", V2 = "dddddddd-0000-4000-8000-000000000002";
const R1 = "eeeeeeee-0000-4000-8000-000000000001", R2 = "eeeeeeee-0000-4000-8000-000000000002";
const rec = (value: any) => ({ value: { value, role: "reader" } });

const recordMap = {
  block: {
    [ROOT]: rec({ id: ROOT, type: "page", last_edited_time: Date.UTC(2026, 1, 3, 4, 5, 6), properties: { title: [["Home"]] },
      content: ["b-text", "b-sync", "b-ref", "b-ref2", "b-pdf", "b-vid", "b-db"] }),
    [OTHER]: rec({ id: OTHER, type: "page", properties: { title: [["Other page"]] } }),
    "b-text": rec({ id: "b-text", type: "text", properties: { title: [["See "], ["‣", [["p", OTHER]]], [" on "], ["‣", [["d", { type: "daterange", start_date: "2024-06-01", end_date: "2024-06-03" }]]], [" with "], ["‣", [["u", "user-1"]]]] } }),
    "b-sync": rec({ id: "b-sync", type: "transclusion_container", content: ["b-sync-1"] }),
    "b-sync-1": rec({ id: "b-sync-1", type: "text", properties: { title: [["shared once"]] } }),
    "b-ref": rec({ id: "b-ref", type: "transclusion_reference", format: { transclusion_reference_pointer: { id: "b-sync", table: "block" } } }),
    "b-ref2": rec({ id: "b-ref2", type: "transclusion_reference", format: { transclusion_reference_pointer: { id: "zz-not-loaded", table: "block" } } }),
    "b-pdf": rec({ id: "b-pdf", type: "pdf", properties: { source: [["attachment:123:report.pdf"]], title: [["report.pdf"]], caption: [["Q3 ", [["b"]]]] } }),
    "b-vid": rec({ id: "b-vid", type: "video", properties: { source: [["https://youtube.com/watch?v=1"]] } }),
    "b-db": rec({ id: "b-db", type: "collection_view", collection_id: COLL, view_ids: [V1, V2], space_id: "sp" }),
  },
  collection: {
    [COLL]: rec({ id: COLL, name: [["Tasks"]], schema: {
      title: { name: "Name", type: "title" },
      st: { name: "Stage", type: "status", options: [{ id: "o1", value: "Done", color: "green" }, { id: "o2", value: "Todo", color: "gray" }, { id: "o3", value: "Doing", color: "blue" }],
        groups: [{ id: "g1", name: "To-do", optionIds: ["o2"] }, { id: "g2", name: "In progress", optionIds: ["o3"] }, { id: "g3", name: "Complete", optionIds: ["o1"] }] },
      pr: { name: "Priority", type: "number" },
      rl: { name: "Blocked by", type: "relation", collection_id: COLL },
      pp: { name: "Owner", type: "person" },
      fx: { name: "Score", type: "formula" },
      dn: { name: "Done", type: "checkbox" },
    } }),
  },
  collection_view: {
    [V1]: rec({ id: V1, type: "table", name: "All tasks",
      format: { table_properties: [{ property: "title", visible: true }, { property: "pr", visible: true }, { property: "st", visible: true }, { property: "pp", visible: false }],
        property_filters: [{ id: "f", filter: { property: "dn", filter: { operator: "checkbox_is", value: { type: "exact", value: false } } } }] },
      query2: { sort: [{ property: "pr", direction: "descending" }], filter: { operator: "and", filters: [
        { property: "st", filter: { operator: "enum_is", value: { type: "exact", value: "Doing" } } },
        { property: "pr", filter: { operator: "number_greater_than", value: { type: "exact", value: "1" } } },
        { property: "st", filter: { operator: "date_is", value: { type: "relative", value: "today" } } },
      ] } } }),
    [V2]: rec({ id: V2, type: "board", name: "Board", format: { board_columns_by: { property: "st", type: "groupBy" } }, query2: { group_by: "st" } }),
  },
  notion_user: {},
};
const rows = {
  [R1]: { id: R1, type: "page", last_edited_time: Date.UTC(2026, 0, 1), properties: { title: [["First"]], st: [["Doing"]], pr: [["3"]], rl: [["‣", [["p", R2]]]], pp: [["‣", [["u", "user-1"]]]] }, content: ["x"] },
  [R2]: { id: R2, type: "page", properties: { title: [["Second"]], st: [["Todo"]], dn: [["Yes"]] } },
};

function mockNotion() {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    const body = JSON.parse(init?.body ?? "{}");
    if (url.endsWith("/api/v3/loadPageChunk")) return Response.json({ recordMap });
    if (url.includes("/api/v3/queryCollection")) {
      assert.equal(body.collection.id, COLL);
      return Response.json({ result: { reducerResults: { collection_group_results: { blockIds: [R1, R2] } } }, recordMap: { block: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, rec(v)])), collection: recordMap.collection } });
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}

test("public source: mentions, synced blocks, attachments, editedAt", async (t) => {
  t.after(mockNotion());
  const page = await new NotionPublicSource(`${ORIGIN}/${ROOT.replace(/-/g, "")}`).getPage();
  assert.equal(page.editedAt, undefined, "minute-granular page time is not used as an edit marker");
  const [text, shared, refPtr, missingPtr, pdf, vid] = page.blocks;
  const runs = text.text!;
  assert.equal(runs[1].text, "Other page");
  assert.deepEqual(runs[1].mention, { type: "page", id: OTHER });
  assert.equal(runs[1].href, `${ORIGIN}/${OTHER.replace(/-/g, "")}`);
  assert.equal(runs[3].text, "Jun 1, 2024 → Jun 3, 2024");
  assert.equal(runs[3].mention!.type, "date");
  assert.equal(plainText(shared.text), "shared once", "synced original kept once");
  assert.equal(refPtr.type, "callout", "second occurrence -> pointer");
  assert.equal(refPtr.text![1].href, `${ORIGIN}/${ROOT.replace(/-/g, "")}`);
  assert.equal(missingPtr.type, "callout");
  assert.deepEqual([pdf.type, pdf.fileKind, pdf.name], ["file", "pdf", "report.pdf"]);
  assert.match(pdf.url!, new RegExp(`^${ORIGIN}/image/attachment`));
  assert.equal(pdf.text![0].bold, true);
  assert.equal(vid.type, "bookmark", "hosted web video stays a link card");
});

test("public source: database views, status groups, relations, people", async (t) => {
  t.after(mockNotion());
  const page = await new NotionPublicSource(`${ORIGIN}/${ROOT.replace(/-/g, "")}`).getPage();
  const db = page.blocks.find((b) => b.type === "child_database")!.database!;
  const stage = db.properties.find((p) => p.name === "Stage")!;
  assert.deepEqual(stage.options!.map((o) => [o.name, o.group]), [["Todo", "To-do"], ["Doing", "In progress"], ["Done", "Complete"]]);
  assert.equal(stage.sourceType, "status");
  assert.equal(db.properties.find((p) => p.name === "Blocked by")!.relationDbSourceId, COLL);
  assert.equal(db.properties.find((p) => p.name === "Score")!.computed, "formula");
  const [r1] = db.rows;
  assert.equal(r1.cells["Blocked by"], "Second", "relation shows the related title");
  assert.deepEqual(r1.relations, { "Blocked by": [R2] });
  assert.equal(r1.people!.Owner[0].id, "user-1");
  assert.equal(r1.editedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(db.views!.length, 2);
  assert.deepEqual(db.views![0], {
    name: "All tasks", type: "grid",
    filters: [
      { property: "Stage", operator: "is_any_of", value: ["Doing"] },
      { property: "Priority", operator: "greater_than", value: 1 },
      { property: "Done", operator: "is_unchecked" },
    ],
    filterMatch: "and",
    sorts: [{ property: "Priority", direction: "desc" }],
    order: ["Name", "Priority", "Stage", "Owner"],
    hidden: ["Owner"],
  });
  assert.deepEqual([db.views![1].type, db.views![1].groupBy], ["board", "Stage"]);
});
