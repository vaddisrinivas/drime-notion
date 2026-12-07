// Live file-format import/export against real Drime + Notion. Run: npm run test:live
// Everything created is tracked and trashed/archived in `after`, even on failure.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DrimeSource, walkDocs, semanticOutline, type DocTree, type DocNode, type IdMap } from "../../packages/core/src/index.ts";
import { loadDocTree, readAsset } from "../../packages/cli/src/files/load.ts";
import { writeTreeToDrime, writeTreeToNotion } from "../../packages/cli/src/files/write.ts";
import { readExportTree, downloadImages, writeMarkdownExport } from "../../packages/cli/src/files/export.ts";
import { RUN, skipDrime, skipNotion, drime, notion, sandbox, trackDrimeNote, trackNotionPage, cleanup, readNotionTree } from "./helpers.ts";

after(cleanup);

const FX = new URL("../fixtures/formats/", import.meta.url).pathname;
const find = (t: DocTree, key: string): DocNode => { let hit: DocNode | undefined; walkDocs(t.roots, (n) => { if (n.key === key) hit = n; }); assert.ok(hit, `no node ${key}`); return hit!; };

/** Track every page as soon as it exists, so cleanup works even if a later write fails. */
function tracker(track: (id: string) => string) {
  const seen = new Set<string>();
  return (m: IdMap) => { for (const e of Object.values(m)) if (e.kind === "page" && !seen.has(e.targetId)) { seen.add(e.targetId); track(e.targetId); } };
}

test("vault -> Drime: tree, wikilinks -> Drime links, image uploaded; export back to Markdown matches", { skip: skipDrime, timeout: 300_000 }, async () => {
  const client = drime();
  const tree = loadDocTree("obsidian", join(FX, "vault"), { asDatabase: true });
  tree.roots[0].page.title = `${RUN} vault`;
  const res = await writeTreeToDrime(client, tree, { readAsset, save: tracker(trackDrimeNote) });
  assert.equal(res.pages.length, 8);
  assert.equal(res.uploads, 2, `uploads failed: ${res.failedUploads.join(", ")}`);
  assert.equal(res.databases, 1);
  const id = (k: string) => res.pages.find((p) => p.key === k)!.id;

  // tree: parent links as stored by Drime
  const alphaNote = await client.getNote(id("Projects/Alpha.md"));
  assert.equal(alphaNote.parent_id ?? alphaNote.parentId, id("Projects/"));
  // wikilinks -> Drime page links, image -> uploaded Drime file
  const welcome = JSON.parse((await client.getNote(id("Welcome.md"))).content_json);
  const flat = JSON.stringify(welcome);
  for (const k of ["Projects/Alpha.md", "Projects/Beta.md", "Projects/Archive/Old.md"]) assert.ok(flat.includes(client.pageUrl(id(k))), `link to ${k}`);
  const img = welcome.find((b: any) => b.type === "image");
  assert.match(img.props.url, /\/api\/v1\/file-entries\/\d+/);
  const root = JSON.parse((await client.getNote(id("/"))).content_json);
  assert.equal(root.filter((b: any) => b.type === "subPage").length, 3);
  assert.ok(JSON.parse((await client.getNote(id("Reading/"))).content_json).some((b: any) => b.type === "inlineDatabase"));

  // export the tree back to an Obsidian vault and compare semantically
  const src = new DrimeSource(client);
  const exported = await readExportTree({ kind: "drime", getPage: (pid) => src.getPage(pid), urlsOf: (pid) => [client.pageUrl(pid), pid] }, id("/"), { recursive: true });
  const images = await downloadImages(exported, client);
  assert.equal(images.size, 2, "both uploaded images download back with the Drime token");
  const pngHeader = [0x89, 0x50, 0x4e, 0x47];
  for (const d of images.values()) assert.deepEqual([...d.bytes.subarray(0, 4)], pngHeader);
  const out = mkdtempSync(join(tmpdir(), "dn-live-vault-"));
  writeMarkdownExport(exported, images, out, "obsidian");
  const again = loadDocTree("obsidian", out);
  const rootDir = `${RUN} vault`;
  const outline = (t: DocTree, key: string) => {
    const n = find(t, key);
    const link = (h: string) => (h.startsWith("doc:") ? find(t, h.slice(4)).page.title : h.startsWith("asset:") ? "asset" : h);
    return { title: n.page.title, icon: n.page.icon, tags: n.tags, body: semanticOutline(n.page.blocks, link) };
  };
  for (const k of ["Welcome.md", "Projects/Alpha.md", "Projects/Beta.md", "Projects/Archive/Old.md"]) {
    assert.deepEqual(outline(again, `${rootDir}/${k}`), outline(tree, k), `semantic mismatch in ${k}`);
  }
  assert.ok(readFileSync(join(out, rootDir, "Welcome.md"), "utf8").includes("[[Alpha|the Alpha project]]"));
});

test("ENEX -> Drime: notes under a notebook page, image + attachment uploaded", { skip: skipDrime, timeout: 180_000 }, async () => {
  const client = drime();
  const tree = loadDocTree("enex", join(FX, "notebook.enex"));
  tree.roots[0].page.title = `${RUN} enex`;
  const res = await writeTreeToDrime(client, tree, { readAsset, save: tracker(trackDrimeNote) });
  assert.equal(res.pages.length, 3);
  assert.equal(res.uploads, 2, `uploads failed: ${res.failedUploads.join(", ")}`);
  const g = JSON.parse((await client.getNote(res.pages[1].id)).content_json);
  assert.equal(g.filter((b: any) => b.type === "checkListItem").length, 2);
  assert.match(g.find((b: any) => b.type === "image").props.url, /file-entries\/\d+/);
  assert.ok(/file-entries\/\d+/.test(JSON.stringify(g.find((b: any) => JSON.stringify(b).includes("receipt.txt")))));
  const dev = JSON.parse((await client.getNote(res.pages[2].id)).content_json);
  assert.ok(dev.some((b: any) => b.type === "codeBlock"));
});

test("markdown -> Notion under the sandbox page", { skip: skipNotion, timeout: 180_000 }, async () => {
  const client = notion();
  const tree = loadDocTree("markdown", join(FX, "vault/Welcome.md"));
  tree.roots[0].page.title = `${RUN} markdown`;
  const res = await writeTreeToNotion(client, sandbox(), tree, { readAsset, save: tracker(trackNotionPage) });
  assert.equal(res.pages.length, 1);
  const blocks = await readNotionTree(res.pages[0].id);
  const types = blocks.map((b) => b.type);
  for (const t of ["heading_1", "callout", "to_do", "numbered_list_item", "table", "code", "equation", "toggle", "divider"]) assert.ok(types.includes(t), `missing ${t} in ${types.join(",")}`);
  assert.equal(blocks[0].text, "#start #docs");
  const toggle = blocks.find((b) => b.type === "toggle");
  assert.equal(toggle.children?.[0]?.text, "Hidden paragraph.");
  const todo = blocks.find((b) => b.type === "to_do" && b.text === "ship it");
  assert.equal(todo.children?.[0]?.text, "nested under a task");
});
