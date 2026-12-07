import { test } from "node:test";
import assert from "node:assert/strict";
import { irBlockToNotion, irBlocksToNotion, notionBlocksToIR, type IRBlock } from "../../packages/core/src/index.ts";
import { loadJson, norm } from "./helpers.ts";

const p = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });

test("rich text: annotations, link, default color", () => {
  const n = irBlockToNotion({ type: "paragraph", text: [{ text: "x", bold: true, href: "https://a.test" }, { text: "y", color: "red" }] });
  const [a, b] = n.paragraph.rich_text;
  assert.deepEqual(a.text, { content: "x", link: { url: "https://a.test" } });
  assert.equal(a.annotations.bold, true);
  assert.equal(a.annotations.color, "default");
  assert.equal(b.text.link, null);
  assert.equal(b.annotations.color, "red");
});

test("heading level clamps to 1..3", () => {
  assert.equal(irBlockToNotion({ type: "heading", level: 2 }).type, "heading_2");
  assert.equal(irBlockToNotion({ type: "heading", level: 9 }).type, "heading_3");
  assert.equal(irBlockToNotion({ type: "heading", level: 0 }).type, "heading_1");
  assert.equal(irBlockToNotion({ type: "heading" }).type, "heading_1");
});

test("simple text blocks map 1:1", () => {
  for (const t of ["paragraph", "bulleted_list_item", "numbered_list_item", "toggle", "quote"] as const) {
    const n = irBlockToNotion({ type: t, text: [{ text: "z" }] });
    assert.equal(n.type, t);
    assert.equal(n.object, "block");
    assert.equal(n[t].rich_text[0].text.content, "z");
  }
});

test("to_do, callout, code", () => {
  assert.equal(irBlockToNotion({ type: "to_do", checked: true }).to_do.checked, true);
  assert.equal(irBlockToNotion({ type: "to_do" }).to_do.checked, false);
  assert.deepEqual(irBlockToNotion({ type: "callout", emoji: "🔥" }).callout.icon, { emoji: "🔥" });
  assert.equal(irBlockToNotion({ type: "callout" }).callout.icon, undefined);
  assert.equal(irBlockToNotion({ type: "code", language: "rust" }).code.language, "rust");
  assert.equal(irBlockToNotion({ type: "code" }).code.language, "plain text");
});

test("divider, image, equation, bookmark", () => {
  assert.deepEqual(irBlockToNotion({ type: "divider" }), { object: "block", type: "divider", divider: {} });
  assert.deepEqual(irBlockToNotion({ type: "image", url: "https://i.test/a.png" }).image, { type: "external", external: { url: "https://i.test/a.png" } });
  assert.equal(irBlockToNotion({ type: "equation", latex: "x^2" }).equation.expression, "x^2");
  const bm = irBlockToNotion({ type: "bookmark", url: "https://b.test", text: [{ text: "cap" }] });
  assert.equal(bm.bookmark.url, "https://b.test");
  assert.equal(bm.bookmark.caption[0].text.content, "cap");
});

test("children nest under the typed payload", () => {
  const n = irBlockToNotion({ type: "toggle", text: [{ text: "t" }], children: [p("inner")] });
  assert.equal(n.toggle.children[0].type, "paragraph");
  assert.equal(irBlockToNotion(p("leaf")).paragraph.children, undefined);
});

test("table rows are padded to the widest row", () => {
  const n = irBlockToNotion({ type: "table", tableRows: [[[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]], [[{ text: "d" }]]] });
  assert.equal(n.table.table_width, 3);
  assert.equal(n.table.children.length, 2);
  for (const r of n.table.children) assert.equal(r.table_row.cells.length, 3);
  assert.deepEqual(n.table.children[1].table_row.cells[2], []);
  assert.equal(irBlockToNotion({ type: "table", tableRows: [] }).table.table_width, 1);
});

test("child_page / child_database fall back to a paragraph", () => {
  assert.equal(irBlockToNotion({ type: "child_page", text: [{ text: "Sub" }] }).type, "paragraph");
  assert.equal(irBlockToNotion({ type: "child_database", text: [{ text: "DB" }] }).type, "paragraph");
});

test("column_list with >=2 non-empty columns is kept (empty columns dropped)", () => {
  const out = irBlocksToNotion([{ type: "column_list", children: [
    { type: "column", children: [p("L")] },
    { type: "column", children: [] },
    { type: "column", children: [p("R")] },
  ] }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "column_list");
  assert.equal(out[0].column_list.children.length, 2);
  assert.equal(out[0].column_list.children[0].column.children[0].paragraph.rich_text[0].text.content, "L");
});

test("column_list with <2 non-empty columns flattens inline", () => {
  const out = irBlocksToNotion([
    p("before"),
    { type: "column_list", children: [{ type: "column", children: [p("only"), p("two")] }, { type: "column" }] },
    p("after"),
  ]);
  assert.deepEqual(out.map((b) => b.paragraph.rich_text[0].text.content), ["before", "only", "two", "after"]);
  assert.deepEqual(irBlocksToNotion([{ type: "column_list", children: [] }]), []);
});

test("Notion -> IR -> Notion -> IR is stable for the sample page", () => {
  const ir1 = notionBlocksToIR(loadJson("samples/notion-page.json").blocks);
  const ir2 = notionBlocksToIR(irBlocksToNotion(ir1).map(unwrapChildren));
  assert.deepEqual(norm(ir2), norm(ir1));
});

// The writer nests children inside the typed payload (Notion create shape);
// the reader expects them on the block (Notion read shape). Lift them up.
function unwrapChildren(b: any): any {
  const data = b[b.type] ?? {};
  const { children, ...rest } = data;
  return { ...b, [b.type]: rest, ...(children ? { children: children.map(unwrapChildren) } : {}) };
}
