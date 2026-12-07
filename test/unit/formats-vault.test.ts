// Obsidian vault import / export, offline (fake Drime).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DrimeClient, DrimeSource, buildVaultTree, walkDocs, pagesToVault, liftTags, semanticOutline, parseMarkdown,
  type DocNode, type DocTree, type IRBlock,
} from "../../packages/core/src/index.ts";
import { loadDocTree, readAsset, listFiles } from "../../packages/cli/src/files/load.ts";
import { writeTreeToDrime, planTree } from "../../packages/cli/src/files/write.ts";
import { readExportTree, downloadImages, writeMarkdownExport } from "../../packages/cli/src/files/export.ts";
import { installFakeDrime } from "../support/fake-drime.ts";

const VAULT = new URL("../fixtures/formats/vault/", import.meta.url).pathname;
const find = (t: DocTree, key: string): DocNode => { let hit: DocNode | undefined; walkDocs(t.roots, (n) => { if (n.key === key) hit = n; }); assert.ok(hit, `no node ${key}`); return hit!; };
const PNG = readFileSync(join(VAULT, "attachments/logo.png"));

test("vault -> page tree: folders, folder notes, front-matter, links, embeds", () => {
  const t = loadDocTree("obsidian", VAULT);
  const shape: string[] = [];
  walkDocs(t.roots, (n, d) => shape.push(`${"  ".repeat(d)}${n.page.title}`));
  assert.deepEqual(shape, ["vault", "  Projects", "    Archive", "      Old", "    Alpha", "    Beta", "  Reading", "    Dune", "    Neuromancer", "  Welcome"]);
  const welcome = find(t, "Welcome.md");
  assert.equal(welcome.page.icon, "👋");
  assert.deepEqual(welcome.tags, ["start", "docs"]);
  assert.equal(find(t, "Projects/").page.icon, "📁", "folder note supplies the folder page body + icon");
  const links = JSON.stringify(welcome.page.blocks);
  for (const ref of ["doc:Projects/Alpha.md", "doc:Projects/Beta.md", "doc:Projects/Archive/Old.md", "asset:attachments/logo.png"]) assert.ok(links.includes(ref), ref);
  const alpha = find(t, "Projects/Alpha.md");
  assert.deepEqual(alpha.properties, { status: "active", priority: 1 });
  assert.ok(JSON.stringify(alpha.page.blocks).includes("doc:Welcome.md"));
  assert.ok(JSON.stringify(alpha.page.blocks).includes("doc:Projects/Beta.md"), "relative .md link resolved");
  assert.ok(JSON.stringify(alpha.page.blocks).includes("asset:attachments/diagram.png"), "relative ../ image resolved");
  assert.ok(JSON.stringify(find(t, "Projects/Beta.md").page.blocks).includes("doc:Projects/Alpha.md"), "path-style wikilink");
  assert.deepEqual(t.warnings, ['Projects/Archive/Old.md: unresolved link "Does Not Exist"']);
  assert.ok(existsSync(t.assets["attachments/logo.png"].path!), "asset paths are absolute");
  // unresolved link keeps its text, loses the href
  const old = JSON.stringify(find(t, "Projects/Archive/Old.md").page.blocks);
  assert.ok(old.includes("Does Not Exist") && !old.includes("wikilink:"));
});

test("--as-database: a folder of notes with shared front-matter becomes a typed database", () => {
  const t = loadDocTree("obsidian", VAULT, { asDatabase: true });
  const reading = find(t, "Reading/");
  assert.equal(reading.children.length, 0);
  const db = reading.database!;
  assert.deepEqual(db.properties.map((p) => `${p.name}:${p.type}`), ["Name:text", "author:text", "rating:number", "finished:checkbox", "started:date", "tags:multi_select"]);
  assert.deepEqual(db.rows.map((r) => r.title), ["Dune", "Neuromancer"]);
  assert.deepEqual(db.rows[0].cells, { author: "Frank Herbert", rating: 5, finished: true, started: "2024-01-10", tags: ["scifi", "classic"] });
  assert.equal(db.rows[0].body?.[0].type, "paragraph");
  // Projects has a sub-folder: not folded
  assert.equal(find(t, "Projects/").database, undefined);
  assert.equal(planTree(t).databases, 1);
});

test("tags line lifts back into front-matter", () => {
  const { tags, blocks } = liftTags([{ type: "paragraph", text: [{ text: "#a #b-c" }] }, { type: "paragraph", text: [{ text: "x" }] }]);
  assert.deepEqual(tags, ["a", "b-c"]);
  assert.equal(blocks.length, 1);
  assert.deepEqual(liftTags([{ type: "paragraph", text: [{ text: "#a and words" }] }]).tags, []);
});

/** Serve Drime file-entry downloads (the fake only answers the JSON API). */
function serveFiles(): () => void {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = String(input?.url ?? input);
    if (/\/api\/v1\/file-entries\/\d+$/.test(u) && (init?.method ?? "GET") === "GET") return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    return inner(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = inner; };
}

test("vault -> Drime (fake) -> Markdown vault: tree, links, uploads, semantic round trip", async () => {
  const fake = installFakeDrime();
  const unserve = serveFiles();
  try {
    const drime = new DrimeClient({ token: "t", retryBaseMs: 0 });
    const tree = loadDocTree("obsidian", VAULT, { asDatabase: true });
    const res = await writeTreeToDrime(drime, tree, { readAsset });
    assert.equal(res.pages.length, 8); // vault, Projects, Archive, Old, Alpha, Beta, Reading (rows folded into its database), Welcome
    assert.equal(res.uploads, 2);
    assert.equal(res.databases, 1);
    assert.deepEqual(res.failedUploads, []);
    const id = (k: string) => res.pages.find((p) => p.key === k)!.id;
    // tree: parent ids + native subPage blocks
    assert.equal(fake.notes.get(id("Projects/Alpha.md"))!.parent_id, id("Projects/"));
    assert.deepEqual(fake.childrenOf(id("/")).map((n) => n.title), ["Projects", "Reading", "Welcome"]);
    const rootContent = fake.content(id("/"));
    assert.deepEqual(rootContent.filter((b) => b.type === "subPage").map((b) => b.props.noteId), [id("Projects/"), id("Reading/"), id("Welcome.md")]);
    // links -> Drime page URLs, images -> uploaded file URLs, tags line first
    const welcome = fake.content(id("Welcome.md"));
    const flat = JSON.stringify(welcome);
    assert.ok(flat.includes(drime.pageUrl(id("Projects/Alpha.md"))));
    assert.ok(flat.includes(drime.pageUrl(id("Projects/Archive/Old.md"))));
    assert.equal(welcome[0].content[0].text, "#start #docs");
    const img = welcome.find((b) => b.type === "image");
    assert.match(img.props.url, /^https:\/\/app\.drime\.cloud\/api\/v1\/file-entries\/\d+$/);
    assert.equal(fake.notes.get(id("Welcome.md"))!.icon?.emoji, "👋");
    // database on the Reading page with row bodies
    const db = [...fake.dbs.values()][0];
    assert.equal(db.note_id, id("Reading/"));
    assert.equal(db.rows.length, 2);
    assert.ok(fake.content(id("Reading/")).some((b) => b.type === "inlineDatabase"));
    assert.ok(Object.values(res.idMap).every((e) => e.done));

    // export the tree back as an Obsidian vault
    const src = new DrimeSource(drime);
    const root = await readExportTree({ kind: "drime", getPage: (pid) => src.getPage(pid), urlsOf: (pid) => [drime.pageUrl(pid), pid] }, id("/"), { recursive: true });
    const images = await downloadImages(root, drime);
    assert.equal(images.size, 2);
    const out = mkdtempSync(join(tmpdir(), "dn-vault-"));
    writeMarkdownExport(root, images, out, "obsidian");
    const files = listFiles(out);
    for (const f of ["vault.md", "vault/Welcome.md", "vault/Projects.md", "vault/Projects/Alpha.md", "vault/Projects/Archive/Old.md", "vault/Reading.md"]) assert.ok(files.includes(f), `exported ${f} (got ${files.join(", ")})`);
    assert.equal(files.filter((f) => f.startsWith("attachments/")).length, 2);
    const welcomeMd = readFileSync(join(out, "vault/Welcome.md"), "utf8");
    assert.match(welcomeMd, /^---\nicon: 👋\ntags:\n  - start\n  - docs\nsource: https:\/\/app\.drime\.cloud\/dpages\//);
    assert.ok(welcomeMd.includes("[[Alpha|the Alpha project]]"), welcomeMd);
    assert.ok(/!\[\[(logo|image-\d+)\.png\]\]/.test(welcomeMd));

    // semantic diff: re-import the exported vault and compare against the input
    const again = loadDocTree("obsidian", out); // the export folder is the vault (attachments/ at its root)
    const outline = (t: DocTree, key: string) => {
      const n = find(t, key);
      const titleOf = (h: string) => { if (!h.startsWith("doc:")) return h.startsWith("asset:") ? "asset" : h; return find(t, h.slice(4)).page.title; };
      return { title: n.page.title, icon: n.page.icon, tags: n.tags, body: semanticOutline(n.page.blocks, titleOf) };
    };
    for (const k of ["Welcome.md", "Projects/Alpha.md", "Projects/Beta.md", "Projects/Archive/Old.md"]) {
      assert.deepEqual(outline(again, `vault/${k}`), outline(tree, k), `semantic mismatch in ${k}`);
    }
  } finally { unserve(); fake.restore(); }
});

test("pagesToVault: gfm flavor uses relative .md links and duplicate titles get suffixes", () => {
  const files = pagesToVault([{ id: "r", page: { title: "Root", blocks: [{ type: "paragraph", text: [{ text: "to child", href: "https://x/c2" }] }] }, children: [
    { id: "c1", page: { title: "Same", blocks: [] }, children: [] },
    { id: "c2", urls: ["https://x/c2"], page: { title: "Same", blocks: [{ type: "image", url: "https://img/a.png" }] }, children: [] },
  ] }], { flavor: "gfm", imageFile: (u) => (u === "https://img/a.png" ? "a.png" : undefined) });
  assert.deepEqual(files.map((f) => f.path), ["Root.md", "Root/Same.md", "Root/Same 2.md"]);
  assert.ok(files[0].text.includes("[to child](Root/Same%202.md)"), files[0].text);
  assert.ok(files[2].text.includes("![](../attachments/a.png)"), files[2].text);
  assert.equal(parseMarkdown(files[2].text).frontMatter?.title, "Same");
});

test("single markdown file import resolves images next to it", () => {
  const t = loadDocTree("markdown", join(VAULT, "Projects/Alpha.md"));
  assert.equal(t.roots.length, 1);
  assert.equal(t.roots[0].page.title, "Alpha");
  const imgs: IRBlock[] = [];
  walkDocs(t.roots, (n) => imgs.push(...n.page.blocks.filter((b) => b.type === "image")));
  assert.equal(imgs.length, 0, "../attachments is outside the note's folder: reported missing, not guessed");
  assert.ok(t.warnings.some((w) => /missing image/.test(w)));
});
