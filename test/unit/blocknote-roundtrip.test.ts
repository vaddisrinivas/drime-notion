import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blockToBlockNote, pageToBlockNote, blockNoteToIR, blockNoteDocToIR,
  type IRBlock, type IRBlockType,
} from "../../packages/core/src/index.ts";
import { loadJson, norm } from "./helpers.ts";

const golden: IRBlock[] = loadJson("test/fixtures/golden-ir.json");
const roundTrip = (blocks: IRBlock[]) => blockNoteDocToIR(JSON.parse(JSON.stringify(blocks.map(blockToBlockNote))));

// Known lossy fields (documented, asserted separately below):
//  - bookmark: caption runs ride in a JSON `caption` prop (asserted below).
//  - child_page: BlockNote `subPage` points at the target note, so the
//    round-tripped block has sourceId = targetId (title kept in props.title).
const LOSSY = new Set<IRBlockType>(["bookmark", "child_page"]);

test("golden fixture covers every IRBlockType except child_database", () => {
  const all: IRBlockType[] = ["heading", "paragraph", "bulleted_list_item", "numbered_list_item", "to_do", "toggle",
    "quote", "code", "divider", "image", "callout", "table", "equation", "bookmark", "column_list", "column", "child_page"];
  const seen = new Set<string>();
  const walk = (bs: IRBlock[]) => bs.forEach((b) => { seen.add(b.type); if (b.children) walk(b.children); });
  walk(golden);
  for (const t of all) assert.ok(seen.has(t), `fixture missing ${t}`);
});

test("IR -> BlockNote -> IR is lossless for all non-lossy block types", () => {
  const lossless = golden.filter((b) => !LOSSY.has(b.type));
  assert.deepEqual(norm(roundTrip(lossless)), norm(lossless));
});

test("bookmark round trip keeps url and formatted caption", () => {
  const src = golden.find((b) => b.type === "bookmark")!;
  const [out] = roundTrip([src]);
  assert.equal(out.type, "bookmark");
  assert.equal(out.url, src.url);
  assert.deepEqual(norm(out.text), [{ text: "Drime", italic: true }]);
  const [noCaption] = roundTrip([{ type: "bookmark", url: "https://only.url" }]);
  assert.deepEqual(norm(noCaption.text), [{ text: "https://only.url" }]);
});

test("child_page with targetId -> subPage -> child_page pointing at the target", () => {
  const src = golden.find((b) => b.type === "child_page")!;
  const bn = blockToBlockNote(src);
  assert.equal(bn.type, "subPage");
  assert.deepEqual(bn.props, { noteId: "note-42", title: "Child title" });
  const [out] = roundTrip([src]);
  assert.equal(out.type, "child_page");
  assert.equal(out.sourceId, "note-42");
  assert.deepEqual(norm(out.text), [{ text: "Child title" }]);
});

test("BlockNote shapes for key block types", () => {
  const bn = pageToBlockNote({ title: "t", blocks: golden });
  const byType = (t: string) => bn.find((b) => b.type === t)!;
  assert.equal(bn.length, golden.length);
  assert.ok(bn.every((b) => typeof b.id === "string" && b.id.length === 36));
  assert.equal(byType("heading").props.level, 1);
  assert.equal(byType("checkListItem").props.checked, true);
  assert.equal(byType("codeBlock").props.language, "python");
  assert.equal(byType("math").props.latex, "a^2+b^2=c^2");
  assert.equal(byType("callout").props.emoji, "💡");
  assert.equal(byType("divider").content, undefined);
  assert.equal(byType("image").content, undefined);
  assert.equal(byType("columnList").children.length, 2);
  const table: any = byType("table");
  assert.equal(table.content.type, "tableContent");
  assert.equal(table.content.columnWidths.length, 2);
  const para = bn.find((b) => b.type === "paragraph")!;
  const link: any = para.content!.find((i) => i.type === "link");
  assert.equal(link.href, "https://drime.cloud");
  assert.deepEqual(link.content[0].styles, { bold: true });
  const strike: any = para.content!.find((i: any) => i.text === "strike");
  assert.deepEqual(strike.styles, { strike: true });
});

test("child_database and unresolved child_page fall back gracefully", () => {
  const unresolvedDb = blockToBlockNote({ type: "child_database", database: { title: "Tasks", properties: [], rows: [] } });
  assert.equal(unresolvedDb.type, "callout");
  const resolvedDb = blockToBlockNote({ type: "child_database", targetDbId: "db1", targetViewId: "v1" });
  assert.equal(resolvedDb.type, "inlineDatabase");
  assert.equal(resolvedDb.props.databaseId, "db1");
  assert.equal(resolvedDb.props.defaultViewId, "v1");
  const [back] = blockNoteDocToIR([resolvedDb]);
  assert.equal(back.type, "child_database");
  assert.equal(back.sourceId, "db1");
  const unresolvedPage = blockToBlockNote({ type: "child_page", text: [{ text: "Sub" }] });
  assert.equal(unresolvedPage.type, "paragraph");
});

test("column width defaults to 1 when missing / non-positive", () => {
  assert.equal(blockToBlockNote({ type: "column", width: 0 }).props.width, 1);
  assert.equal(blockToBlockNote({ type: "column" }).props.width, 1);
});

test("blockNoteToIR: unknown types -> paragraph; array-shaped table cells", () => {
  assert.equal(blockNoteToIR({ type: "weird", content: [{ type: "text", text: "w", styles: {} }] }).type, "paragraph");
  const t = blockNoteToIR({ type: "table", content: { rows: [{ cells: [[{ type: "text", text: "c", styles: {} }]] }] } });
  assert.equal(t.tableRows![0][0][0].text, "c");
  assert.deepEqual(blockNoteDocToIR(undefined as any), []);
});
