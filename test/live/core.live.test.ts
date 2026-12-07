// Live end-to-end checks against real Drime + Notion. Run: npm run test:live
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  NotionPublicSource, NotionTarget, migrateTree, memoryStore, backfillRowBodies, hydrateRowBodies,
  type IRBlock,
} from "../../packages/core/src/index.ts";
import {
  RUN, PUBLIC_DB_URL, skipDrime, skipNotion, drime, notion, sandbox,
  trackDrimeNote, trackNotionPage, cleanup, readNotionTree,
} from "./helpers.ts";

after(cleanup);

const li = (t: string, children?: IRBlock[]): IRBlock => ({ type: "bulleted_list_item", text: [{ text: t }], ...(children ? { children } : {}) });

test("notion writer: deep nesting, columns, >100 blocks, long text, odd code language", { skip: skipNotion, timeout: 180_000 }, async () => {
  const blocks: IRBlock[] = [
    li("L1", [li("L2", [li("L3", [li("L4", [li("L5")])])])]),
    { type: "column_list", children: [
      { type: "column", children: [li("colA", [li("colA-child", [li("colA-grandchild")])])] },
      { type: "column", children: [{ type: "paragraph", text: [{ text: "colB" }] }] },
    ] },
    { type: "code", language: "cobol", text: [{ text: "x".repeat(4500) }] },
    { type: "table", tableRows: [[[{ text: "h1" }], [{ text: "h2" }]], [[{ text: "a" }], [{ text: "b" }]]] },
    ...Array.from({ length: 120 }, (_, i) => ({ type: "paragraph", text: [{ text: `p${i}` }] }) as IRBlock),
  ];
  const res = await new NotionTarget(notion(), sandbox()).writePage({ title: `${RUN} writer`, blocks });
  trackNotionPage(res.id);
  const tree = await readNotionTree(res.id);
  const flat = (bs: any[]): string[] => bs.flatMap((b) => [b.text, ...flat(b.children ?? [])]);
  const texts = flat(tree);
  for (const t of ["L5", "colA-grandchild", "colB", "p0", "p119"]) assert.ok(texts.includes(t), `missing ${t}`);
  const code = tree.find((b) => b.type === "code");
  assert.equal(code.text.length, 4500, "long code kept whole across 2000-char chunks");
  assert.ok(tree.some((b) => b.type === "table"));
});

test("migrate published DB -> Drime with verify, re-run is a no-op", { skip: skipDrime, timeout: 300_000 }, async () => {
  const src = new NotionPublicSource(PUBLIC_DB_URL);
  const store = memoryStore();
  const res = await migrateTree(src, drime(), src.pageId, { store, verify: true, concurrency: 2, delayMs: 150 });
  trackDrimeNote(res.rootId);
  assert.deepEqual(res.failures, []);
  assert.equal(res.databases, 1);
  assert.equal(res.rowBodies, res.rows, "every row with a page body carried it");
  assert.ok(res.verify.every((v) => v.ok), JSON.stringify(res.verify));
  const rowsInMap = Object.values(res.idMap).filter((e) => e.kind === "row").length;
  assert.equal(rowsInMap, res.rows);
  // body of a row really landed
  const dbEntry = Object.values(res.idMap).find((e) => e.kind === "database")!;
  const rows = await drime().listRows(dbEntry.targetId);
  assert.ok(rows.every((r: any) => JSON.parse(r.values.__row_note ?? "[]").length > 0));
  const again = await migrateTree(src, drime(), src.pageId, { store, delayMs: 100 });
  assert.equal(again.pages, 0); assert.equal(again.databases, 0);
});

test("backfill dry run matches every row of a freshly migrated DB", { skip: skipDrime, timeout: 300_000 }, async () => {
  const src = new NotionPublicSource(PUBLIC_DB_URL);
  const res = await migrateTree(src, drime(), src.pageId, { delayMs: 150 });
  trackDrimeNote(res.rootId);
  const dbId = Object.values(res.idMap).find((e) => e.kind === "database")!.targetId;
  const page = await src.getPageById(src.pageId);
  await hydrateRowBodies(page.database!, (id) => src.getPageById(id));
  const plan = await backfillRowBodies(drime(), dbId, page.database!, { dryRun: true });
  assert.equal(plan.filter((p) => p.action === "skip-has-body").length, page.database!.rows.length);
});
