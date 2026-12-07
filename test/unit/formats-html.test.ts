// Generic HTML <-> IR, HTML export snapshot, PDF export (when a Chromium is available).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { htmlToIR, irToHtml, parseHtml, decodeEntities, htmlDocumentTitle, findAll, textContent, type IRBlock } from "../../packages/core/src/index.ts";
import { renderHtmlExport } from "../../packages/cli/src/files/export.ts";
import { findPdfRenderer, pdfPageCount } from "../../packages/cli/src/files/pdf.ts";
import { loadJson, norm } from "./helpers.ts";

const golden = () => loadJson<IRBlock[]>("test/fixtures/golden-ir.json");

test("HTML export snapshot (golden IR)", () => {
  const html = irToHtml({ title: "Golden <page>", icon: "🧪", blocks: golden() });
  const snap = readFileSync(new URL("../fixtures/formats/golden.html", import.meta.url), "utf8");
  assert.equal(html, snap, "regenerate test/fixtures/formats/golden.html if the change is intended");
  assert.ok(html.startsWith("<!DOCTYPE html>") && html.includes("<style>") && html.includes("<title>Golden &lt;page&gt;</title>"));
});

test("IR -> HTML -> IR keeps the structure (colors/columns aside)", () => {
  const g = golden();
  const back = htmlToIR(irToHtml({ title: "T", blocks: g }));
  const strip = (bs: IRBlock[]): IRBlock[] => bs.flatMap((b): IRBlock[] => {
    if (b.type === "column_list" || b.type === "column") return strip(b.children ?? []);
    if (b.type === "child_page") return [{ type: "paragraph", text: [{ text: "📄 Child title" }] }];
    const c: IRBlock = { ...b, text: b.text?.map((r) => ({ ...r, color: undefined })) };
    if (b.type === "bookmark") c.text = [{ text: "Drime" }];
    if (b.type === "table") c.tableRows = b.tableRows!.map((r, ri) => r.map((cell) => cell.map((x) => ({ ...x, ...(ri === 0 ? { bold: true } : {}) }))));
    if (b.children) c.children = strip(b.children);
    return [c];
  });
  assert.deepEqual(norm(back), norm(strip(g)));
});

test("htmlToIR: tolerant parsing of messy real-world HTML", () => {
  const html = `<!doctype html><html><head><title>Doc &amp; co</title><style>p{}</style><script>alert(1)</script></head>
  <body><p>One <b>bold <i>both</i></b><br>line two &nbsp; &mdash; &#x1F600; &unknown;
  <p>Unclosed para with <a href="https://a.test">link</a>
  <ul><li>item <ul><li>nested</ul><li><input type="checkbox" checked> task</ul>
  <div><span style="font-weight:700">styled</span> <span style="font-family:Courier New">mono</span></div>
  <p>Image inline <img src="x.png" alt="pic"> after</p>
  <pre class="language-js"><code>let a = 1;
let b = 2;</code></pre>
  <table><thead><tr><th>h</th></tr></thead><tbody><tr><td>c<br>d</td></tr></tbody></table>
  <details><summary>more</summary><p>hidden</p></details>
  <!-- comment --><h5>deep heading</h5></body></html>`;
  assert.equal(htmlDocumentTitle(html), "Doc & co");
  assert.deepEqual(norm(htmlToIR(html)), norm([
    { type: "paragraph", text: [{ text: "One " }, { text: "bold ", bold: true }, { text: "both", bold: true, italic: true }, { text: "\nline two   — 😀 &unknown;" }] },
    { type: "paragraph", text: [{ text: "Unclosed para with " }, { text: "link", href: "https://a.test" }] },
    { type: "bulleted_list_item", text: [{ text: "item" }], children: [{ type: "bulleted_list_item", text: [{ text: "nested" }] }] },
    { type: "to_do", checked: true, text: [{ text: "task" }] },
    { type: "paragraph", text: [{ text: "styled", bold: true }, { text: " " }, { text: "mono", code: true }] },
    { type: "paragraph", text: [{ text: "Image inline" }] },
    { type: "image", url: "x.png", caption: "pic" },
    { type: "paragraph", text: [{ text: "after" }] },
    { type: "code", language: "js", text: [{ text: "let a = 1;\nlet b = 2;" }] },
    { type: "table", tableRows: [[[{ text: "h", bold: true }]], [[{ text: "c\nd" }]]] },
    { type: "toggle", text: [{ text: "more" }], children: [{ type: "paragraph", text: [{ text: "hidden" }] }] },
    { type: "heading", level: 3, text: [{ text: "deep heading" }] },
  ]));
});

test("html-dom: entities, xml mode, void + raw elements", () => {
  assert.equal(decodeEntities("a&lt;b&gt;&amp;&quot;&#39;&#x41;&nbsp;&copy"), "a<b>&\"'A ©");
  const x = parseHtml(`<root><Item a="1"/><Item a="2">t<![CDATA[<raw>]]></Item></root>`, { xml: true });
  const items = findAll(x, (e) => e.tag === "Item");
  assert.equal(items.length, 2);
  assert.equal(textContent(items[1]), "t<raw>");
  const h = parseHtml(`<p>a<img src=x>b<style>p > a {}</style></p>`);
  assert.equal(findAll(h, (e) => e.tag === "img").length, 1);
  assert.equal(textContent(findAll(h, (e) => e.tag === "style")[0]), "p > a {}");
});

test("HTML export of a page tree links pages relatively and inlines images", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const root = { id: "11111111-1111-1111-1111-111111111111", page: { title: "Root", blocks: [
    { type: "paragraph", text: [{ text: "go", href: "https://app.drime.cloud/dpages/22222222-2222-2222-2222-222222222222" }] },
    { type: "image", url: "https://img.test/a.png" },
    { type: "child_page", sourceId: "22222222-2222-2222-2222-222222222222", text: [{ text: "Sub-page" }] },
  ] as IRBlock[] }, children: [{ id: "22222222-2222-2222-2222-222222222222", page: { title: "Kid", blocks: [] }, children: [] }] };
  const docs = renderHtmlExport(root, new Map([["https://img.test/a.png", { name: "a.png", mime: "image/png", bytes: png }]]));
  assert.deepEqual(docs.map((d) => d.path), ["Root.html", "Root/Kid.html"]);
  assert.ok(docs[0].html.includes(`href="Root/Kid.html"`));
  assert.ok(docs[0].html.includes(`src="data:image/png;base64,iVBORw=="`));
  assert.ok(docs[0].html.includes(`<a class="child-page" href="Root/Kid.html">📄 Kid</a>`));
  const linked = renderHtmlExport(root, new Map([["https://img.test/a.png", { name: "a.png", mime: "image/png", bytes: png }]]), { inlineImages: false });
  assert.ok(linked[0].html.includes(`src="assets/a.png"`));
});

test("PDF export via a local headless Chromium", async (t) => {
  const r = await findPdfRenderer();
  if (!r) { t.skip("no Playwright / Chromium found (npx playwright install chromium)"); return; }
  const out = join(mkdtempSync(join(tmpdir(), "dn-pdf-")), "golden.pdf");
  const long: IRBlock[] = [...golden(), ...Array.from({ length: 80 }, (_, i) => ({ type: "paragraph", text: [{ text: `filler paragraph ${i} to force a second page` }] }) as IRBlock)];
  await r.render(irToHtml({ title: "PDF test", blocks: long }), out);
  const bytes = new Uint8Array(readFileSync(out));
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 5)), "%PDF-");
  assert.ok(pdfPageCount(bytes) >= 2, `expected >= 2 pages, got ${pdfPageCount(bytes)}`);
});
