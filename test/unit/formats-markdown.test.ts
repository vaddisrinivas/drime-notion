// Markdown (GFM + Obsidian) <-> IR, offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  irToMarkdown, markdownToIR, parseMarkdown, parseInline, renderInline, splitFrontMatter, stringifyFrontMatter,
  calloutTypeForEmoji, emojiForCalloutType, type IRBlock, type IRInline,
} from "../../packages/core/src/index.ts";
import { MarkdownSource } from "../../packages/cli/src/sources/markdown.ts";
import { loadJson, norm } from "./helpers.ts";

/** What Markdown can carry: drop colors (except highlight), flatten columns,
 *  bookmarks -> link paragraphs, child pages -> their title text. */
function mdLossy(blocks: IRBlock[]): IRBlock[] {
  const runs = (rs?: IRInline[]) => rs?.map((r) => { const c = { ...r }; if (c.color && c.color !== "yellow_background") delete c.color; return c; });
  const out: IRBlock[] = [];
  for (const b of blocks) {
    if (b.type === "column_list" || b.type === "column") { out.push(...mdLossy(b.children ?? [])); continue; }
    if (b.type === "bookmark") { out.push({ type: "paragraph", text: (b.text ?? []).map((r) => ({ ...r, italic: undefined, text: r.text, href: b.url })) }); continue; }
    if (b.type === "child_page") { out.push({ type: "paragraph", text: [{ text: (b.text ?? []).map((r) => r.text).join("") }] }); continue; }
    const c: IRBlock = { ...b, text: runs(b.text) };
    if (b.tableRows) c.tableRows = b.tableRows.map((r) => r.map((cell) => runs(cell)!));
    if (b.children) c.children = mdLossy(b.children);
    out.push(c);
  }
  return out;
}

test("golden IR -> Markdown -> IR keeps everything Markdown can carry", () => {
  const golden = loadJson<IRBlock[]>("test/fixtures/golden-ir.json");
  const md = irToMarkdown(golden);
  const back = markdownToIR(md);
  assert.deepEqual(norm(back), norm(mdLossy(golden)));
  // and it is a fixed point: a second trip changes nothing
  assert.equal(irToMarkdown(back), md);
});

test("golden markdown snapshot", () => {
  const md = irToMarkdown(loadJson<IRBlock[]>("test/fixtures/golden-ir.json"));
  for (const want of ["# Title", "plain **bold***italic*<u>under</u>~~strike~~`code`red[**link**](https://drime.cloud)", "- bullet\n  - nested bullet", "1. one\n\n   nested para", "- [x] done\n- [ ] todo",
    "<details>\n<summary>toggle</summary>\n\n> hidden quote\n\n</details>", "```python\nprint(1)\n```", "![cap](https://example.com/a.png)", "> [!tip]\n> note",
    "| **h1** | h2 |\n| --- | --- |\n| a | [b](https://x.test) |", "$$\na^2+b^2=c^2\n$$"]) {
    assert.ok(md.includes(want), `missing:\n${want}\n--- in ---\n${md}`);
  }
});

test("inline: nesting, escapes, code spans, autolinks, underscores", () => {
  const cases: IRInline[][] = [
    [{ text: "a" }, { text: "b", italic: true }, { text: "c", italic: true, bold: true }, { text: "d", italic: true }],
    [{ text: "literal *stars* and _under_ [brackets] `ticks` <tag> | pipes \\ back" }],
    [{ text: "snake_case_name stays" }],
    [{ text: "code with `tick`", code: true }],
    [{ text: "both", bold: true, italic: true }, { text: " then " }, { text: "struck", strikethrough: true, bold: true }],
    [{ text: "visit https://example.com now" }],
    [{ text: "link", bold: true }, { text: " " }, { text: "here", bold: true, href: "https://a.b/c d" }],
    [{ text: "1. not a list" }],
    [{ text: "# not a heading" }],
    [{ text: "==not highlight==" }],
  ];
  for (const runs of cases) {
    const md = irToMarkdown([{ type: "paragraph", text: runs }]);
    assert.deepEqual(norm(markdownToIR(md)), norm([{ type: "paragraph", text: runs }]), `round trip of ${md}`);
  }
  assert.ok(!irToMarkdown([{ type: "paragraph", text: [{ text: "snake_case" }] }]).includes("\\_"), "intraword underscores are not escaped");
  assert.deepEqual(parseInline("see <https://x.dev> and www.example.org."), [
    { text: "see " }, { text: "https://x.dev", href: "https://x.dev" }, { text: " and " }, { text: "www.example.org", href: "https://www.example.org" }, { text: "." },
  ]);
  assert.deepEqual(parseInline("__strong__ _em_ ***both***"), [
    { text: "strong", bold: true }, { text: " " }, { text: "em", italic: true }, { text: " " }, { text: "both", bold: true, italic: true },
  ]);
  assert.deepEqual(parseInline("a <mark>hi</mark> ==lite== <ins>u</ins>"), [
    { text: "a " }, { text: "hi", color: "yellow_background" }, { text: " " }, { text: "lite", color: "yellow_background" }, { text: " " }, { text: "u", underline: true },
  ]);
  assert.equal(renderInline([{ text: "x", color: "yellow_background" }], { flavor: "obsidian" }), "==x==");
});

test("blocks: nested lists, tasks, loose items, setext, indented code, html comments", () => {
  const md = [
    "Title", "=====", "",
    "- a", "    - b (4-space indent)", "\t- c (tab)", "- [X] done", "  continuation of done", "",
    "3. three", "4. four", "",
    "<!-- a comment",
    "spanning lines -->", "",
    "    indented code", "    second line", "",
    "Para with  ", "hard break", "",
    "~~~js", "x = 1", "~~~",
  ].join("\n");
  const ir = markdownToIR(md);
  assert.deepEqual(norm(ir), norm([
    { type: "heading", level: 1, text: [{ text: "Title" }] },
    { type: "bulleted_list_item", text: [{ text: "a" }], children: [
      { type: "bulleted_list_item", text: [{ text: "b (4-space indent)" }] },
      { type: "bulleted_list_item", text: [{ text: "c (tab)" }] },
    ] },
    { type: "to_do", checked: true, text: [{ text: "done continuation of done" }] },
    { type: "numbered_list_item", text: [{ text: "three" }] },
    { type: "numbered_list_item", text: [{ text: "four" }] },
    { type: "code", language: "text", text: [{ text: "indented code\nsecond line" }] },
    { type: "paragraph", text: [{ text: "Para with\nhard break" }] },
    { type: "code", language: "js", text: [{ text: "x = 1" }] },
  ]));
  // Obsidian keeps single newlines
  assert.deepEqual(markdownToIR("one\ntwo", { softBreak: "newline" }), [{ type: "paragraph", text: [{ text: "one\ntwo" }] }]);
  // code containing a fence gets a longer fence
  const tricky: IRBlock[] = [{ type: "code", language: "md", text: [{ text: "```js\nx\n```" }] }];
  assert.deepEqual(markdownToIR(irToMarkdown(tricky)), tricky);
});

test("Obsidian: wikilinks, embeds, callouts with titles / custom emoji", () => {
  const ir = markdownToIR("See [[Other Note|the other]] and [[Folder/Page#Sec]].\n\n![[pic.png|200]]\n\n![[Embedded Note]]\n\n> [!warning] Careful\n> body text\n\n> [!note|🦄] custom", { softBreak: "newline" });
  assert.deepEqual(norm(ir), norm([
    { type: "paragraph", text: [{ text: "See " }, { text: "the other", href: "wikilink:Other Note" }, { text: " and " }, { text: "Folder/Page > Sec", href: "wikilink:Folder/Page#Sec" }, { text: "." }] },
    { type: "image", url: "wikilink:pic.png" },
    { type: "paragraph", text: [{ text: "Embedded Note", href: "wikilink:Embedded Note" }] },
    { type: "callout", emoji: "⚠️", text: [{ text: "Careful" }], children: [{ type: "paragraph", text: [{ text: "body text" }] }] },
    { type: "callout", emoji: "🦄", text: [{ text: "custom" }] },
  ]));
  assert.deepEqual(calloutTypeForEmoji("💡"), { type: "tip" });
  assert.deepEqual(calloutTypeForEmoji("🦄"), { type: "note", meta: "🦄" });
  assert.equal(emojiForCalloutType("NOTE"), undefined);
  assert.equal(emojiForCalloutType("danger"), "🚨");
  // custom emoji survives the round trip
  const c: IRBlock[] = [{ type: "callout", emoji: "🦄", text: [{ text: "x" }] }];
  assert.deepEqual(markdownToIR(irToMarkdown(c)), c);
  // wikilink rendering via mapLink
  const md = irToMarkdown([{ type: "paragraph", text: [{ text: "Alpha", href: "doc:1" }, { text: " / " }, { text: "the beta", href: "doc:2" }] }], {
    mapLink: (h) => (h === "doc:1" ? "wikilink:Alpha" : "wikilink:Projects/Beta"),
  });
  assert.equal(md, "[[Alpha]] / [[Projects/Beta|the beta]]\n");
});

test("front-matter: parse + stringify round trip", () => {
  const src = "---\ntitle: \"Hello: world\"\ntags:\n  - a\n  - b\nicon: 📘\nrating: 4\ndone: true\nempty:\naliases: [x, 'y, z']\n---\n# Body\n";
  const { data, body } = splitFrontMatter(src);
  assert.deepEqual(data, { title: "Hello: world", tags: ["a", "b"], icon: "📘", rating: 4, done: true, empty: null, aliases: ["x", "y, z"] });
  assert.equal(body, "# Body\n");
  const again = splitFrontMatter(stringifyFrontMatter(data) + body);
  assert.deepEqual(again.data, data);
  assert.equal(stringifyFrontMatter({}), "");
  assert.equal(parseMarkdown("no front matter").frontMatter, null);
});

test("MarkdownSource (CLI) uses the core converter: front-matter title + icon", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "dn-md-"));
  const f = join(dir, "note.md");
  writeFileSync(f, "---\ntitle: From FM\nicon: 🧪\n---\n# Heading\n\n- [ ] task\n");
  const page = await new MarkdownSource(f).getPage();
  assert.equal(page.title, "From FM");
  assert.equal(page.icon, "🧪");
  assert.equal(page.blocks[1].type, "to_do");
});
