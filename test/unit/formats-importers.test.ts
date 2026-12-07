// Confluence, Google Docs and Evernote importers + zip/bytes helpers, offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import {
  confluencePageToIR, gdocHtmlToIR, unwrapGoogleUrl, parseEnex, buildEnexTree, md5Hex, base64ToBytes, bytesToBase64, walkDocs,
  DrimeClient, type DocTree, type IRBlock,
} from "../../packages/core/src/index.ts";
import { loadDocTree, readAsset } from "../../packages/cli/src/files/load.ts";
import { readZip } from "../../packages/cli/src/files/zip.ts";
import { writeTreeToDrime } from "../../packages/cli/src/files/write.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { norm } from "./helpers.ts";

const FX = new URL("../fixtures/formats/", import.meta.url).pathname;
const titles = (t: DocTree) => { const o: string[] = []; walkDocs(t.roots, (n, d) => o.push(`${"  ".repeat(d)}${n.page.title}`)); return o; };

test("Confluence HTML space export -> page tree with resolved links + attachments", () => {
  const t = loadDocTree("confluence", join(FX, "confluence"));
  assert.deepEqual(titles(t), ["Engineering Handbook", "  Home", "    Getting Started"]);
  assert.deepEqual(t.warnings, []);
  const home = t.roots[0].children[0];
  assert.deepEqual(norm(home.page.blocks), norm([
    { type: "paragraph", text: [{ text: "Welcome to the " }, { text: "Engineering Handbook", bold: true }, { text: ". New here? Read " }, { text: "Getting Started", href: "doc:Getting-Started_65539.html" }, { text: "." }] },
    { type: "heading", level: 2, text: [{ text: "Principles" }] },
    { type: "numbered_list_item", text: [{ text: "Ship small changes" }] },
    { type: "numbered_list_item", text: [{ text: "Write it down" }], children: [{ type: "numbered_list_item", text: [{ text: "Decisions go in ADRs" }] }] },
    { type: "callout", emoji: "⚠️", text: [{ text: "Never deploy on Fridays." }] },
  ]));
  const gs = home.children[0].page.blocks;
  const types = gs.map((b) => b.type);
  assert.deepEqual(types, ["paragraph", "heading", "code", "callout", "image", "heading", "to_do", "to_do", "table", "toggle"]);
  assert.equal(gs[2].language, "bash");
  assert.equal(gs[2].text![0].text, "brew install node\nnpm ci");
  assert.equal(gs[4].url, "asset:attachments/65539/65540.png");
  assert.deepEqual([gs[6].checked, gs[7].checked], [true, false]);
  assert.equal(gs[9].children![0].text![0].text, "Restart and try again.");
  assert.ok(Object.keys(t.assets).length === 1 && readAsset(Object.values(t.assets)[0]).length > 0);
  // no page chrome (metadata, attachments section, breadcrumbs) leaks into the body
  const all = JSON.stringify(t);
  for (const junk of ["Created by", "Attachments:", "Document generated"]) assert.ok(!all.includes(junk), junk);
});

test("Confluence storage format (REST / XML) macros", () => {
  const xhtml = `<p>Intro <ac:link><ri:page ri:content-title="Other Page" /><ac:plain-text-link-body><![CDATA[see other]]></ac:plain-text-link-body></ac:link></p>
<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">python</ac:parameter><ac:plain-text-body><![CDATA[print("hi")]]></ac:plain-text-body></ac:structured-macro>
<ac:structured-macro ac:name="note"><ac:parameter ac:name="title">Heads up</ac:parameter><ac:rich-text-body><p>Body</p></ac:rich-text-body></ac:structured-macro>
<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Done thing</ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Open thing</ac:task-body></ac:task></ac:task-list>
<ac:image ac:alt="chart"><ri:attachment ri:filename="chart.png" /></ac:image>
<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">More</ac:parameter><ac:rich-text-body><p>Hidden</p></ac:rich-text-body></ac:structured-macro>`;
  const { blocks } = confluencePageToIR(xhtml);
  assert.deepEqual(norm(blocks), norm([
    { type: "paragraph", text: [{ text: "Intro " }, { text: "see other", href: "confluence-page:Other Page" }] },
    { type: "code", language: "python", text: [{ text: 'print("hi")' }] },
    { type: "callout", emoji: "📝", text: [{ text: "Heads up", bold: true }], children: [{ type: "paragraph", text: [{ text: "Body" }] }] },
    { type: "to_do", checked: true, text: [{ text: "Done thing" }] },
    { type: "to_do", checked: false, text: [{ text: "Open thing" }] },
    { type: "image", url: "attachments/chart.png", caption: "chart" },
    { type: "toggle", text: [{ text: "More" }], children: [{ type: "paragraph", text: [{ text: "Hidden" }] }] },
  ]));
});

test("Google Docs HTML export: class styles, flat lists nested, redirects unwrapped, comments dropped", () => {
  const { title, blocks } = gdocHtmlToIR(readFileSync(join(FX, "gdoc/ProjectPlan.html"), "utf8"));
  assert.equal(title, "Project Plan");
  assert.deepEqual(norm(blocks), norm([
    { type: "heading", level: 1, text: [{ text: "Overview" }] },
    { type: "paragraph", text: [{ text: "This doc has " }, { text: "bold", bold: true }, { text: ", " }, { text: "italic", italic: true }, { text: ", " }, { text: "struck", strikethrough: true }, { text: " text and a " }, { text: "roadmap link", href: "https://example.com/roadmap?x=1" }, { text: "." }] },
    { type: "heading", level: 2, text: [{ text: "Milestones" }] },
    { type: "bulleted_list_item", text: [{ text: "Design" }], children: [{ type: "bulleted_list_item", text: [{ text: "Wireframes" }] }, { type: "bulleted_list_item", text: [{ text: "Review" }] }] },
    { type: "bulleted_list_item", text: [{ text: "Build" }] },
    { type: "numbered_list_item", text: [{ text: "Kickoff" }] },
    { type: "numbered_list_item", text: [{ text: "Launch" }] },
    { type: "to_do", checked: false, text: [{ text: "Book venue" }] },
    { type: "code", language: "text", text: [{ text: "npm run build\nnpm test" }] },
    { type: "image", url: "images/image1.png", caption: "Timeline chart" },
    { type: "table", tableRows: [[[{ text: "Owner", bold: true }], [{ text: "Task", bold: true }]], [[{ text: "Ana" }], [{ text: "API" }]]] },
  ]));
  assert.equal(unwrapGoogleUrl("https://www.google.com/url?q=https://a.b/%3Fx&sa=D"), "https://a.b/?x");
  const t = loadDocTree("gdoc", join(FX, "gdoc/ProjectPlan.html"));
  assert.equal(t.roots.length, 1);
  assert.ok(JSON.stringify(t.roots[0].page.blocks).includes("asset:images/image1.png"));
});

/** Build a zip in memory (one stored + one deflated entry per file, alternating). */
function makeZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0; let k = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? enc.encode(content) : content;
    const deflate = k++ % 2 === 1;
    const body = deflate ? deflateRawSync(data) : Buffer.from(data);
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, body); centrals.push(ch, n);
    offset += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

test("zip: Google Docs 'Web page (zipped)' and a zipped Confluence space import directly", () => {
  const dir = mkdtempSync(join(tmpdir(), "dn-zip-"));
  const png = new Uint8Array(readFileSync(join(FX, "gdoc/images/image1.png")));
  const gz = join(dir, "ProjectPlan.zip");
  writeFileSync(gz, makeZip({ "ProjectPlan.html": readFileSync(join(FX, "gdoc/ProjectPlan.html"), "utf8"), "images/image1.png": png }));
  assert.deepEqual(readZip(new Uint8Array(readFileSync(gz))).map((e) => [e.name, e.data.length]), [["ProjectPlan.html", readFileSync(join(FX, "gdoc/ProjectPlan.html")).length], ["images/image1.png", png.length]]);
  const g = loadDocTree("gdoc", gz);
  assert.equal(g.roots[0].page.title, "Project Plan");
  assert.deepEqual(readAsset(g.assets["images/image1.png"]), png);

  const cz = join(dir, "ENG.zip");
  const files: Record<string, string | Uint8Array> = {};
  for (const f of ["index.html", "Home_65538.html", "Getting-Started_65539.html"]) files[`ENG/${f}`] = readFileSync(join(FX, "confluence", f), "utf8");
  files["ENG/attachments/65539/65540.png"] = new Uint8Array(readFileSync(join(FX, "confluence/attachments/65539/65540.png")));
  writeFileSync(cz, makeZip(files));
  const c = loadDocTree("confluence", cz);
  assert.deepEqual(titles(c), ["Engineering Handbook", "  Home", "    Getting Started"]);
  assert.ok(readAsset(c.assets["attachments/65539/65540.png"]).length > 0);
});

test("ENEX: notes, ENML (legacy + v10 todos, code blocks), resources by MD5, tags", () => {
  const notes = parseEnex(readFileSync(join(FX, "notebook.enex"), "utf8"));
  assert.deepEqual(notes.map((n) => n.title), ["Groceries & errands", "Dev notes"]);
  const [a, b] = notes;
  assert.deepEqual(a.tags, ["home", "errands"]);
  assert.equal(a.created, "2024-03-01T08:00:00Z");
  assert.deepEqual(a.resources.map((r) => [r.fileName, r.mime, r.hash]), [["logo.png", "image/png", "2cd8bde463f5d82aae0f0cec061d6b8f"], ["receipt.txt", "text/plain", "17b8f931068345055c3e719aab14f158"]]);
  assert.deepEqual(a.blocks.map((x) => x.type), ["paragraph", "to_do", "to_do", "paragraph", "image", "bulleted_list_item", "bulleted_list_item", "paragraph"]);
  assert.deepEqual([a.blocks[1].checked, a.blocks[2].checked], [true, false]);
  assert.equal(a.blocks[4].url, "asset:enex:2cd8bde463f5d82aae0f0cec061d6b8f");
  assert.deepEqual(a.blocks[7].text![1], { text: "📎 receipt.txt", href: "asset:enex:17b8f931068345055c3e719aab14f158" });
  assert.deepEqual(norm(b.blocks), norm([
    { type: "heading", level: 1, text: [{ text: "Setup" }] },
    { type: "to_do", checked: true, text: [{ text: "Clone repo" }] },
    { type: "to_do", checked: false, text: [{ text: "Run tests" }] },
    { type: "code", language: "text", text: [{ text: "npm ci\nnpm test" }] },
    { type: "paragraph", text: [{ text: "See " }, { text: "Evernote", href: "https://evernote.com" }, { text: "." }] },
    { type: "divider" },
    { type: "table", tableRows: [[[{ text: "k" }], [{ text: "v" }]]] },
  ]));
  const t = buildEnexTree(notes, { notebookTitle: "notebook" });
  assert.deepEqual(titles(t), ["notebook", "  Groceries & errands", "  Dev notes"]);
  assert.deepEqual(t.roots[0].children[0].tags, ["home", "errands"]);
  assert.equal(Object.keys(t.assets).length, 2);
});

test("ENEX -> Drime (fake): images and attachments uploaded, links point at Drime files", async () => {
  const fake = installFakeDrime();
  try {
    const t = loadDocTree("enex", join(FX, "notebook.enex"));
    const res = await writeTreeToDrime(new DrimeClient({ token: "t", retryBaseMs: 0 }), t, { readAsset });
    assert.equal(res.pages.length, 3);
    assert.equal(res.uploads, 2);
    assert.equal(fake.uploads.length, 2);
    const g = fake.content(res.pages[1].id);
    assert.match(g.find((x: any) => x.type === "image").props.url, /file-entries\/\d+$/);
    assert.ok(JSON.stringify(g).includes("📎 receipt.txt") && /file-entries\/\d+/.test(JSON.stringify(g.at(-2))));
    assert.equal(g[0].content[0].text, "#home #errands");
  } finally { fake.restore(); }
});

test("bytes: md5 (RFC 1321 vectors) + base64", () => {
  const enc = new TextEncoder();
  assert.equal(md5Hex(enc.encode("")), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5Hex(enc.encode("abc")), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(md5Hex(enc.encode("12345678901234567890123456789012345678901234567890123456789012345678901234567890")), "57edf4a22be3c955ac49da2e2107b67a");
  const bytes = new Uint8Array(Array.from({ length: 300 }, (_, i) => (i * 37) & 255));
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  assert.equal(bytesToBase64(enc.encode("hi!")), "aGkh");
  assert.deepEqual(base64ToBytes("aG k\nh"), enc.encode("hi!"));
});

test("CLI: import-files --dry-run --json plans without network or credentials", () => {
  const cli = new URL("../../packages/cli/src/cli.ts", import.meta.url).pathname;
  const run = (...a: string[]) => JSON.parse(execFileSync(process.execPath, [cli, "import-files", ...a, "--dry-run", "--json", "--no-history"], { encoding: "utf8", env: { ...process.env, DRIME_API_TOKEN: "", NOTION_TOKEN: "" } }));
  const v = run("--from", "obsidian", "--path", join(FX, "vault"), "--as-database");
  assert.equal(v.dryRun, true);
  assert.equal(v.pages, 8);
  assert.equal(v.databases, 1);
  assert.equal(v.assets, 2);
  const e = run("--from", "enex", "--path", join(FX, "notebook.enex"));
  assert.equal(e.pages, 3);
  const c = run("--from", "confluence", "--path", join(FX, "confluence"));
  assert.equal(c.pages, 3);
  const g = run("--from", "gdoc", "--path", join(FX, "gdoc/ProjectPlan.html"));
  assert.equal(g.pages, 1);
  const help = execFileSync(process.execPath, [cli, "help"], { encoding: "utf8" });
  assert.match(help, /import-files/);
  assert.match(help, /export-files/);
});

export type { IRBlock };
