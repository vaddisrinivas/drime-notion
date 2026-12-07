// Row-body hydration, backfill matching/planning, and id parsing (all offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hydrateRowBodies, normTitle, notionIdFrom, drimeDbIdFrom, backfillRowBodies, DrimeClient,
  type IRDatabase,
} from "../../packages/core/src/index.ts";

const db = (): IRDatabase => ({
  title: "Q",
  properties: [{ name: "Name", type: "text", isTitle: true }],
  rows: [
    { title: "5. Longest Palindromic Substring", cells: {}, sourceId: "a", hasBody: true },
    { title: "My template", cells: {}, sourceId: "b", hasBody: true },
    { title: "No body", cells: {}, sourceId: "c" },
    { title: "Dup", cells: {}, sourceId: "d1", hasBody: true },
    { title: "Dup", cells: {}, sourceId: "d2", hasBody: true },
  ],
});
const page = (id: string) => ({ title: id, blocks: [{ type: "paragraph" as const, text: [{ text: `body ${id}` }] }] });

test("hydrateRowBodies fetches only flagged rows, tolerates failures, honours cancel", async () => {
  const d = db();
  const asked: string[] = [];
  const n = await hydrateRowBodies(d, async (id) => { asked.push(id); if (id === "b") throw new Error("boom"); return page(id); });
  assert.deepEqual(asked, ["a", "b", "d1", "d2"]);
  assert.equal(n, 3);
  assert.equal(d.rows[0].body?.[0].text?.[0].text, "body a");
  assert.equal(d.rows[1].body, undefined);
  await assert.rejects(hydrateRowBodies(db(), async (id) => page(id), { isCancelled: () => true }), /cancelled/);
});

test("normTitle / id parsers", () => {
  assert.equal(normTitle("5. Longest  Palindromic—Substring!"), normTitle("5 longest palindromic substring"));
  assert.equal(notionIdFrom("https://x.notion.site/Questions-5b4fb8091de64d399bd48ce6713489d7?pvs=4"), "5b4fb809-1de6-4d39-9bd4-8ce6713489d7");
  assert.equal(notionIdFrom("https://www.notion.so/ws/Page?p=0123456789abcdef0123456789abcdef&pm=s"), "01234567-89ab-cdef-0123-456789abcdef");
  assert.throws(() => notionIdFrom("https://example.com"));
  assert.equal(drimeDbIdFrom("https://app.drime.cloud/dpages/db/267fca24-7c2d-447a-97b3-6d7ae51d9337?view=x"), "267fca24-7c2d-447a-97b3-6d7ae51d9337");
});

test("backfillRowBodies: title match (dups in order), skip existing unless force, dry run writes nothing", async () => {
  const d = db();
  await hydrateRowBodies(d, async (id) => page(id));
  const drimeRows = [
    { id: "r1", values: { F: "5. Longest Palindromic Substring" } },
    { id: "r2", values: { F: "My template", __row_note: JSON.stringify([{ type: "paragraph" }]) } },
    { id: "r3", values: { F: "Dup" } },
    { id: "r4", values: { F: "Dup" } },
  ];
  const puts: { url: string; body: any }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
    if (/note-databases\/DB\/rows\?/.test(url) || /note-databases\/DB\/rows$/.test(url)) return ok({ rows: drimeRows });
    if (/note-databases\/DB$/.test(url)) return ok({ database: { id: "DB", fields: [{ id: "F", is_primary: true }] } });
    if ((init.method ?? "GET") === "POST" && /rows\/r\d/.test(url)) { puts.push({ url, body: JSON.parse(init.body) }); return ok({ row: {} }); }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const c = new DrimeClient({ token: "t" });
    const plan = await backfillRowBodies(c, "DB", d, { dryRun: true });
    assert.equal(puts.length, 0);
    assert.deepEqual(plan.map((i) => [i.title, i.rowId ?? null, i.action]), [
      ["5. Longest Palindromic Substring", "r1", "write"],
      ["My template", "r2", "skip-has-body"],
      ["No body", null, "no-match"],
      ["Dup", "r3", "write"],
      ["Dup", "r4", "write"],
    ]);
    const done = await backfillRowBodies(c, "DB", d, { force: true, resolveUrl: async (u) => u });
    assert.equal(done.filter((i) => i.action === "written").length, 4);
    assert.equal(puts.length, 4);
    assert.match(puts[0].url, /rows\/r1\?_method=PUT/);
    assert.equal(JSON.parse(puts[0].body.values.__row_note)[0].type, "paragraph");
  } finally {
    globalThis.fetch = orig;
  }
});
