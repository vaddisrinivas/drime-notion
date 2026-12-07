// Fidelity: pure mappers (bookmark captions, sub-page titles, mentions,
// synced blocks, attachments, status / formula / rollup / relation / people).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blockToBlockNote, blockNoteDocToIR, notionBlocksToIR, notionReadContext, irBlockToNotion,
  notionDatabaseToIR, irSchemaToNotion, irRowToNotion, readableDate, plainText, mapNotionFilter,
  type IRBlock, type IRDatabase,
} from "../../packages/core/src/index.ts";
import { norm } from "./helpers.ts";

const rt = (blocks: IRBlock[]) => blockNoteDocToIR(JSON.parse(JSON.stringify(blocks.map(blockToBlockNote))));

test("6: bookmark caption keeps bold / italic / link / color through BlockNote", () => {
  const src: IRBlock = { type: "bookmark", url: "https://x.test", text: [
    { text: "Bold", bold: true }, { text: " and " }, { text: "link", href: "https://l.test", italic: true }, { text: " red", color: "red" },
  ] };
  const bn = blockToBlockNote(src);
  assert.equal(bn.props.title, "Bold and link red", "plain title still set for Drime's card");
  assert.equal(typeof bn.props.caption, "string");
  const [out] = rt([src]);
  assert.deepEqual(norm(out.text), norm(src.text));
  // a plain caption needs no extra prop
  assert.equal(blockToBlockNote({ type: "bookmark", url: "https://x.test", text: [{ text: "plain" }] }).props.caption, undefined);
  // a card edited in Drime (caption prop dropped) falls back to the title
  const [fallback] = blockNoteDocToIR([{ type: "bookmark", props: { url: "https://x.test", title: "T" } }]);
  assert.deepEqual(norm(fallback.text), [{ text: "T" }]);
});

test("7: subPage stores and recovers the real sub-page title", () => {
  const bn = blockToBlockNote({ type: "child_page", targetId: "note-1", text: [{ text: "Roadmap" }] });
  assert.deepEqual(bn.props, { noteId: "note-1", title: "Roadmap" });
  const [out] = rt([{ type: "child_page", targetId: "note-1", text: [{ text: "Roadmap" }] }]);
  assert.equal(plainText(out.text), "Roadmap");
  assert.equal(out.sourceId, "note-1");
});

test("14: Notion mentions -> page link (source id kept), readable date, user name", () => {
  const [p] = notionBlocksToIR([{ type: "paragraph", paragraph: { rich_text: [
    { type: "mention", plain_text: "Spec", mention: { type: "page", page: { id: "11111111-2222-3333-4444-555555555555" } } },
    { type: "text", plain_text: " on " },
    { type: "mention", plain_text: "2024-03-05", mention: { type: "date", date: { start: "2024-03-05", end: "2024-03-07" } } },
    { type: "text", plain_text: " by " },
    { type: "mention", plain_text: "@Ada", mention: { type: "user", user: { id: "u1", name: "Ada Lovelace", person: { email: "ada@x.test" } } } },
  ] } }]);
  const [page, , date, , user] = p.text!;
  assert.equal(page.text, "Spec");
  assert.deepEqual(page.mention, { type: "page", id: "11111111-2222-3333-4444-555555555555" });
  assert.equal(page.href, "https://www.notion.so/11111111222233334444555555555555");
  assert.equal(date.text, "Mar 5, 2024 → Mar 7, 2024");
  assert.equal(date.href, undefined);
  assert.equal(user.text, "Ada Lovelace");
  assert.equal((user.mention as any).email, "ada@x.test");
  assert.equal(readableDate("2024-12-31T09:05:00.000Z"), "Dec 31, 2024 09:05");
  assert.equal(readableDate("not a date"), "not a date");
});

test("14: Drime inline mention + date -> IR (and links use the Drime origin)", () => {
  const [b] = blockNoteDocToIR([{ type: "paragraph", content: [
    { type: "mention", props: { noteId: "n-9", label: "Other page", kind: "page" } },
    { type: "text", text: " due ", styles: {} },
    { type: "date", props: { date: "2025-01-02" } },
  ] }], { appOrigin: "https://app.drime.cloud" });
  assert.equal(b.text![0].text, "Other page");
  assert.equal(b.text![0].href, "https://app.drime.cloud/dpages/n-9");
  assert.equal(b.text![2].text, "Jan 2, 2025");
  // to Notion: a link run (Notion has no target-page id for a Drime note)
  const nb = irBlockToNotion(b);
  assert.equal(nb.paragraph.rich_text[0].text.link.url, "https://app.drime.cloud/dpages/n-9");
});

test("16: synced blocks — first occurrence keeps content, repeats point at it", () => {
  const ctx = notionReadContext();
  ctx.pageId = "page-a"; ctx.pageUrl = "https://www.notion.so/pagea";
  const original = { id: "sync-1", type: "synced_block", synced_block: { synced_from: null }, children: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "shared text" }] } }] };
  const ref = { id: "ref-1", type: "synced_block", synced_block: { synced_from: { block_id: "sync-1" } }, children: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "shared text" }] } }] };
  const first = notionBlocksToIR([original, ref], ctx);
  assert.equal(first.length, 2);
  assert.equal(plainText(first[0].text), "shared text");
  assert.equal(first[1].type, "callout");
  assert.match(plainText(first[1].text), /Synced block/);
  assert.equal(first[1].text![1].href, "https://www.notion.so/pagea");
  // another page of the same read: a reference whose source was already kept
  ctx.pageId = "page-b";
  const second = notionBlocksToIR([ref], ctx);
  assert.equal(second[0].type, "callout");
  // a reference seen first (original elsewhere) keeps the content once
  const ctx2 = notionReadContext();
  const once = notionBlocksToIR([ref, ref], ctx2);
  assert.equal(plainText(once[0].text), "shared text");
  assert.equal(once[1].type, "callout");
  // no context -> stateless flattening (old behavior)
  assert.equal(notionBlocksToIR([original, ref]).filter((b) => b.type === "paragraph").length, 2);
});

test("20: Notion file / pdf / video / audio -> IR file (hosted or direct), web videos stay bookmarks", () => {
  const out = notionBlocksToIR([
    { type: "pdf", pdf: { type: "file", file: { url: "https://prod-files-secure.s3.amazonaws.com/x/report.pdf?X-Amz-Signature=1" }, caption: [{ plain_text: "Q3", annotations: { bold: true } }] } },
    { type: "file", file: { type: "external", external: { url: "https://cdn.test/a/archive.zip" }, name: "archive.zip" } },
    { type: "video", video: { type: "external", external: { url: "https://cdn.test/v/clip.mp4" } } },
    { type: "audio", audio: { type: "file", file: { url: "https://s3.amazonaws.com/b/song.mp3" } } },
    { type: "video", video: { type: "external", external: { url: "https://youtube.com/watch?v=1" } } },
  ]);
  assert.deepEqual(out.map((b) => [b.type, b.fileKind]), [["file", "pdf"], ["file", "file"], ["file", "video"], ["file", "audio"], ["bookmark", undefined]]);
  assert.equal(out[0].name, "report.pdf");
  assert.equal(out[0].text![0].bold, true);
  // IR -> BlockNote file blocks, and back
  const bn = out.slice(0, 4).map(blockToBlockNote);
  assert.deepEqual(bn.map((b) => b.type), ["file", "file", "video", "audio"]);
  assert.equal(bn[0].props.name, "report.pdf");
  assert.equal(bn[0].props.caption, "Q3");
  const back = blockNoteDocToIR(JSON.parse(JSON.stringify(bn)));
  assert.deepEqual(back.map((b) => b.fileKind), ["pdf", "file", "video", "audio"]);
  // Drime-native fileLink card -> IR file with a Drime url
  const [fl] = blockNoteDocToIR([{ type: "fileLink", props: { entryId: 42, name: "doc.pdf", mime: "application/pdf", extension: "pdf" } }], { appOrigin: "https://app.drime.cloud" });
  assert.deepEqual([fl.type, fl.fileKind, fl.url, fl.name], ["file", "pdf", "https://app.drime.cloud/api/v1/file-entries/42", "doc.pdf"]);
  // IR -> Notion: external attachment blocks
  const nb = out.slice(0, 4).map(irBlockToNotion);
  assert.deepEqual(nb.map((b) => b.type), ["pdf", "file", "video", "audio"]);
  assert.equal(nb[0].pdf.external.url, out[0].url);
  assert.equal(irBlockToNotion({ type: "file", url: "relative/x.pdf", name: "x.pdf" }).type, "paragraph");
});

test("12/17: status groups order, formula / rollup snapshots, relation + people detail (official API)", () => {
  const def = {
    id: "db-1", title: [{ plain_text: "Tasks" }], properties: {
      Name: { type: "title" },
      Stage: { type: "status", status: {
        options: [{ id: "o1", name: "Done", color: "green" }, { id: "o2", name: "Not started", color: "default" }, { id: "o3", name: "Doing", color: "blue" }],
        groups: [{ name: "To-do", option_ids: ["o2"] }, { name: "In progress", option_ids: ["o3"] }, { name: "Complete", option_ids: ["o1"] }],
      } },
      Score: { type: "formula", formula: { expression: "1+1" } },
      Label: { type: "formula", formula: { expression: "..." } },
      Total: { type: "rollup", rollup: {} },
      Owners: { type: "people" },
      Blocked: { type: "relation", relation: { database_id: "db-2" } },
      Docs: { type: "files" },
    },
  };
  const pages = [{
    id: "row-1", last_edited_time: "2026-01-02T00:00:00.000Z", properties: {
      Name: { type: "title", title: [{ plain_text: "A" }] },
      Stage: { type: "status", status: { name: "Doing" } },
      Score: { type: "formula", formula: { type: "number", number: 2 } },
      Label: { type: "formula", formula: { type: "string", string: "hi" } },
      Total: { type: "rollup", rollup: { type: "array", array: [{ type: "title", title: [{ plain_text: "x" }] }, { type: "number", number: 3 }] } },
      Owners: { type: "people", people: [{ id: "u1", name: "Ada", person: { email: "ada@x.test" } }] },
      Blocked: { type: "relation", relation: [{ id: "r-9" }] },
      Docs: { type: "files", files: [{ name: "a.pdf", file: { url: "https://s3.amazonaws.com/a.pdf" } }] },
    },
  }];
  const db = notionDatabaseToIR(def, pages);
  const p = (n: string) => db.properties.find((x) => x.name === n)!;
  assert.deepEqual(p("Stage").options!.map((o) => [o.name, o.group]), [["Not started", "To-do"], ["Doing", "In progress"], ["Done", "Complete"]]);
  assert.equal(p("Stage").sourceType, "status");
  assert.deepEqual([p("Score").type, p("Score").computed], ["number", "formula"]);
  assert.deepEqual([p("Label").type, p("Total").type, p("Total").computed], ["text", "text", "rollup"]);
  assert.equal(p("Blocked").relationDbSourceId, "db-2");
  const r = db.rows[0];
  assert.deepEqual(r.cells.Score, 2);
  assert.equal(r.cells.Total, "x, 3");
  assert.deepEqual(r.relations, { Blocked: ["r-9"] });
  assert.deepEqual(r.people, { Owners: [{ name: "Ada", email: "ada@x.test", id: "u1" }] });
  assert.deepEqual(r.cells.Docs, ["https://s3.amazonaws.com/a.pdf"]);
  assert.equal(r.sourceId, "row-1");
  assert.equal(r.editedAt, "2026-01-02T00:00:00.000Z");
});

test("11: IR -> Notion relation is real only when the target database is known", () => {
  const db: IRDatabase = {
    title: "A", sourceId: "src-a",
    properties: [{ name: "Name", type: "text", isTitle: true }, { name: "Rel", type: "relation", relationDbSourceId: "src-b" }, { name: "Files", type: "files" }],
    rows: [{ title: "a1", cells: { Rel: "B one", Files: ["https://f.test/x.pdf"] }, relations: { Rel: ["b1", "b-missing"] } }],
  };
  assert.deepEqual(irSchemaToNotion(db).schema.Rel, { rich_text: {} });
  const opts = { dbTarget: (s: string) => (s === "src-b" ? "notion-b" : undefined), rowTarget: (s: string) => (s === "b1" ? "page-b1" : undefined) };
  assert.deepEqual(irSchemaToNotion(db, opts).schema.Rel, { relation: { database_id: "notion-b", single_property: {} } });
  const row: any = irRowToNotion(db, db.rows[0], opts);
  assert.deepEqual(row.Rel, { relation: [{ id: "page-b1" }] });
  assert.deepEqual(row.Files, { files: [{ type: "external", name: "x.pdf", external: { url: "https://f.test/x.pdf" } }] });
  assert.deepEqual((irRowToNotion(db, db.rows[0]) as any).Rel, { rich_text: [{ type: "text", text: { content: "B one" } }] });
});

test("17: Notion view filter operators -> neutral IR operators", () => {
  assert.deepEqual(mapNotionFilter("checkbox_is", { type: "exact", value: true }), { operator: "is_checked" });
  assert.deepEqual(mapNotionFilter("enum_is", { type: "exact", value: "Easy" }), { operator: "is_any_of", value: ["Easy"] });
  assert.deepEqual(mapNotionFilter("number_greater_than", { type: "exact", value: "3" }, "number"), { operator: "greater_than", value: 3 });
  assert.deepEqual(mapNotionFilter("date_is_before", { type: "exact", value: { type: "date", start_date: "2024-01-01" } }), { operator: "before", value: "2024-01-01" });
  assert.equal(mapNotionFilter("date_is", { type: "relative", value: "today" }), null);
  assert.equal(mapNotionFilter("relation_contains", { value: "x" }), null);
  assert.deepEqual(mapNotionFilter("is_empty", undefined), { operator: "is_empty" });
});
