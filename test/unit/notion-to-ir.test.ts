import { test } from "node:test";
import assert from "node:assert/strict";
import { notionBlocksToIR, notionPageTitle, plainText, type IRBlock } from "../../packages/core/src/index.ts";
import { loadJson } from "./helpers.ts";

const sample = loadJson("samples/notion-page.json");
const ir = notionBlocksToIR(sample.blocks);
const extra = notionBlocksToIR(loadJson("test/fixtures/notion-blocks-extra.json"));
const find = (blocks: IRBlock[], type: string) => blocks.filter((b) => b.type === type);

test("sample page: every block maps (no drops)", () => {
  assert.equal(ir.length, sample.blocks.length);
});

test("headings carry levels 1..3", () => {
  const hs = find(ir, "heading");
  assert.deepEqual(hs.map((h) => h.level), [1, 2, 2]);
  assert.equal(plainText(hs[0].text), "Product Spec");
  const h3 = find(extra, "heading")[0];
  assert.equal(h3.level, 3);
});

test("rich text annotations, links and colors", () => {
  const p = ir[1];
  assert.equal(p.type, "paragraph");
  const by = (t: string) => p.text!.find((i) => i.text === t)!;
  assert.equal(by("bold").bold, true);
  assert.equal(by("bold").italic, false);
  assert.equal(by("italic").italic, true);
  assert.equal(by("code").code, true);
  assert.equal(by("link").href, "https://drime.cloud");
  assert.equal(by(" preserved.").href, undefined);
  const h3 = find(extra, "heading")[0].text![0];
  assert.equal(h3.color, "red");
  assert.equal(h3.underline, true);
  assert.equal(h3.strikethrough, true);
});

test("default color is dropped", () => {
  const [b] = notionBlocksToIR([{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "x", annotations: { color: "default" } }] } }]);
  assert.equal(b.text![0].color, undefined);
});

test("lists keep nested children; toggles too", () => {
  const parent = find(extra, "bulleted_list_item")[0];
  assert.equal(parent.children?.length, 1);
  assert.equal(parent.children![0].type, "bulleted_list_item");
  assert.equal(plainText(parent.children![0].text), "Child item");
  assert.equal(find(ir, "numbered_list_item").length, 3);
});

// KNOWN GAP (packages/core/src/mapping/notion-to-ir.ts): the reader only looks at
// block-level `children` (Notion read shape). samples/notion-page.json nests the
// toggle's children inside `toggle.children` (Notion create shape), so they are
// dropped. Flip to a normal test once the mapper also reads `nb[type].children`.
test("children nested inside the typed payload (create shape) are read", () => {
  const toggle = find(ir, "toggle")[0];
  assert.equal(toggle.children?.[0].type, "paragraph");
});

test("to_do checked state", () => {
  assert.deepEqual(find(ir, "to_do").map((t) => t.checked), [true, false]);
});

test("code language, callout emoji, divider", () => {
  assert.equal(find(ir, "code")[0].language, "python");
  assert.equal(find(ir, "callout")[0].emoji, "💡");
  assert.deepEqual(find(ir, "divider")[0], { type: "divider" });
  const [c] = notionBlocksToIR([{ type: "code", code: { rich_text: [] } }]);
  assert.equal(c.language, "text");
});

test("image: external and hosted urls, caption", () => {
  const [ext, hosted] = find(extra, "image");
  assert.equal(ext.url, "https://example.com/pic.png");
  assert.equal(ext.caption, "A caption");
  assert.equal(hosted.url, "https://s3.example.com/hosted.png");
  assert.equal(hosted.caption, "");
});

test("table: rows -> cells -> inline runs; table_row children consumed", () => {
  const t = find(extra, "table")[0];
  assert.equal(t.tableRows?.length, 2);
  assert.equal(t.tableRows![0][0][0].text, "H1");
  assert.equal(t.tableRows![0][0][0].bold, true);
  assert.deepEqual(t.tableRows![1][1], []);
  assert.equal(t.children, undefined);
});

test("equation, bookmark, media -> bookmark", () => {
  assert.equal(find(extra, "equation")[0].latex, "e^{i\\pi} + 1 = 0");
  const [bm, video] = find(extra, "bookmark");
  assert.equal(bm.url, "https://drime.cloud");
  assert.equal(plainText(bm.text), "Drime");
  assert.equal(video.url, "https://youtube.com/watch?v=x");
});

test("column_list -> columns with width ratio and children", () => {
  const cl = find(extra, "column_list")[0];
  assert.equal(cl.children?.length, 2);
  assert.deepEqual(cl.children!.map((c) => c.type), ["column", "column"]);
  assert.equal(cl.children![0].width, 0.5);
  assert.equal(plainText(cl.children![1].children![0].text), "Right");
});

test("synced_block is flattened, table_of_contents omitted, child_page keeps id", () => {
  assert.ok(extra.some((b) => b.type === "paragraph" && plainText(b.text) === "Synced content"));
  const cp = find(extra, "child_page")[0];
  assert.equal(cp.sourceId, "page-123");
  assert.equal(plainText(cp.text), "Sub page");
  // 12 fixture blocks: table_of_contents dropped, synced_block -> 1 paragraph
  assert.equal(extra.length, 11);
});

test("unknown block with text degrades to paragraph; empty unknown dropped", () => {
  const out = notionBlocksToIR([
    { type: "mystery", mystery: { rich_text: [{ plain_text: "keep me" }] } },
    { type: "mystery", mystery: {} },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "paragraph");
});

test("notionPageTitle", () => {
  assert.equal(notionPageTitle({ properties: { Name: { type: "title", title: [{ plain_text: "Hi" }] } } }), "Hi");
  assert.equal(notionPageTitle({ properties: {} }), "Untitled");
  assert.equal(notionPageTitle({ title: [{ plain_text: "DB" }] }), "DB");
});
