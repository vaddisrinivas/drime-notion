// Content hashing used by sync: stable under non-content noise, sensitive to content.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPage, normalizePage, stableStringify, stableUrl, countIRBlocks, type IRPage } from "../../packages/core/src/index.ts";

const base = (): IRPage => ({
  title: "Doc",
  icon: "📘",
  blocks: [
    { type: "heading", level: 2, text: [{ text: "Hello" }] },
    { type: "paragraph", text: [{ text: "a " }, { text: "b", bold: true }] },
    { type: "to_do", checked: false, text: [{ text: "task" }] },
    { type: "toggle", text: [{ text: "t" }], children: [{ type: "paragraph", text: [{ text: "inner" }] }] },
    { type: "image", url: "https://prod-files-secure.s3.us-west-2.amazonaws.com/x/y.png?X-Amz-Signature=aaa&X-Amz-Date=1" },
    { type: "child_page", sourceId: "abc", text: [{ text: "Child" }] },
  ],
});

test("hash ignores ids, edit times, urls' signatures, run splits, false styles, key order", () => {
  const a = base();
  const b = base();
  b.sourceId = "other"; b.sourceUrl = "https://x"; b.editedAt = "2026-01-01T00:00:00Z"; b.cover = "https://c";
  b.blocks[1].text = [{ text: "a", bold: false, italic: false, color: "default" }, { text: " " }, { text: "", code: true }, { text: "b", bold: true }];
  b.blocks[4].url = "https://prod-files-secure.s3.us-west-2.amazonaws.com/x/y.png?X-Amz-Signature=bbb&X-Amz-Date=2";
  b.blocks[5] = { type: "child_page", sourceId: "abc", targetId: "t1", text: [{ text: "Sub-page" }] }; // label/target ignored
  assert.equal(hashPage(a), hashPage(b));
  // re-ordering object keys does not matter
  const rev = (v: any): any => Array.isArray(v) ? v.map(rev)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, rev(x)])) : v;
  const c = rev(a);
  assert.notEqual(JSON.stringify(c), JSON.stringify(a));
  assert.equal(hashPage(a), hashPage(c));
  assert.match(hashPage(a), /^[0-9a-f]{28}$/);
});

test("hash changes on any content change", () => {
  const h = hashPage(base());
  const muts: ((p: IRPage) => void)[] = [
    (p) => { p.title = "Doc 2"; },
    (p) => { p.icon = "🔥"; },
    (p) => { p.blocks[0].level = 3; },
    (p) => { p.blocks[1].text![1].bold = false; },
    (p) => { p.blocks[2].checked = true; },
    (p) => { p.blocks[3].children![0].text = [{ text: "inner!" }]; },
    (p) => { p.blocks[4].url = "https://prod-files-secure.s3.us-west-2.amazonaws.com/x/OTHER.png?X-Amz-Signature=aaa"; },
    (p) => { p.blocks.pop(); },
    (p) => { p.blocks.push({ type: "divider" }); },
    (p) => { p.blocks[1].text![0].href = "https://example.com"; },
    (p) => { p.blocks[5].sourceId = "other-sub-page"; }, // a different sub-page
  ];
  for (const [i, m] of muts.entries()) {
    const p = base(); m(p);
    assert.notEqual(hashPage(p), h, `mutation ${i} must change the hash`);
  }
});

test("helpers: stableUrl, stableStringify, countIRBlocks, normalizePage", () => {
  assert.equal(stableUrl("https://a.s3.amazonaws.com/f.png?sig=1"), "https://a.s3.amazonaws.com/f.png");
  assert.equal(stableUrl("https://example.com/f.png?v=1"), "https://example.com/f.png?v=1");
  assert.equal(stableStringify({ b: 1, a: [2, { d: undefined, c: 3 }] }), '{"a":[2,{"c":3}],"b":1}');
  assert.equal(countIRBlocks(base().blocks), 7);
  assert.deepEqual(normalizePage({ title: " T ", blocks: [] }), { title: "T", blocks: [] });
});
