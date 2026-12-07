/**
 * LIVE real-browser end-to-end suite: Chromium + the unpacked extension, driven
 * only through its real UI (options / popup / job pages), against real Drime +
 * Notion. Verification goes straight to the APIs from the test process.
 *
 * Credentials come from DN_ENV_FILE (see playwright.config.ts): DRIME_API_TOKEN,
 * DRIME_WORKSPACE_ID, NOTION_TOKEN, NOTION_TEST_PARENT (sandbox page). They are
 * typed into the Settings fields and never logged; skipped (with reason) if absent.
 *
 * Everything created is tracked and removed in afterAll — even on failure —
 * and the removal itself is verified: Drime notes are moved to trash
 * (DrimeClient.deleteNote) and must disappear from the note list; Notion
 * pages are archived and must read back archived.
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DrimeClient, NotionClient, NotionPublicSource, plainText } from "../../packages/core/src/index.ts";
import { launchExtension, savedStates, PUBLIC_DB_URL, ASSETS_DIR, type Ext } from "./fixtures.ts";

const env = process.env;
test.skip(!env.DRIME_API_TOKEN, "DRIME_API_TOKEN not set (point DN_ENV_FILE at a dotenv file)");
const hasNotion = !!env.NOTION_TOKEN && !!env.NOTION_TEST_PARENT;
const NO_NOTION = "NOTION_TOKEN / NOTION_TEST_PARENT not set — Notion-API steps skipped";
test.describe.configure({ mode: "serial" });

const RUN = `dn-e2e-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
const hex = (s: string) => /([0-9a-f]{32})(?![0-9a-f])/i.exec(s.replace(/-/g, ""))?.[1]?.toLowerCase();
const dash = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const drime = () => new DrimeClient({ token: env.DRIME_API_TOKEN ?? "", workspaceId: Number(env.DRIME_WORKSPACE_ID) || 0 });
const notion = () => new NotionClient({ token: env.NOTION_TOKEN ?? "" });
const sandboxId = () => dash(hex(env.NOTION_TEST_PARENT ?? "")!);

const drimeNotes = new Set<string>();
const notionPages = new Set<string>();
let ext: Ext;

/** Fail loudly if a secret ever reaches rendered page content. */
async function assertNoSecrets(page: Page) {
  const html = await page.content();
  const values = await page.evaluate(() => [...document.querySelectorAll("input")].map((i) => (i as HTMLInputElement).value).join("\n"));
  for (const k of ["DRIME_API_TOKEN", "NOTION_TOKEN"].filter((k) => env[k])) {
    const v = env[k]!;
    for (const probe of [v, v.slice(-8), v.slice(0, 12)]) {
      expect(html.includes(probe), `${k} fragment rendered in page`).toBe(false);
      expect(values.includes(probe), `${k} fragment left in an input`).toBe(false);
    }
  }
}

async function trackFromStorage() {
  for (const map of Object.values(await savedStates(ext.sw))) {
    for (const e of Object.values(map) as any[]) if (e.kind === "page" && e.targetId) drimeNotes.add(e.targetId);
  }
}

test.beforeAll(async () => {
  await mkdir(ASSETS_DIR, { recursive: true });
  ext = await launchExtension();
});

test.afterAll(async () => {
  try { if (ext) await trackFromStorage(); } catch { /* browser may be gone */ }
  await ext?.close().catch(() => {});
  const errors: string[] = [];
  const d = drime();
  for (const id of [...drimeNotes].reverse()) {
    try { await d.deleteNote(id); } catch (e: any) { if (!/404/.test(String(e?.message))) errors.push(`drime ${id}: ${String(e?.message).slice(0, 120)}`); }
  }
  for (const id of [...notionPages].reverse()) {
    try { await notion().patch(`/pages/${id}`, { archived: true }); } catch (e: any) { errors.push(`notion ${id}: ${String(e?.message).slice(0, 120)}`); }
  }
  // Verify the cleanup really happened.
  const live = new Set((await d.listNotes()).map((n: any) => n.id));
  const leftover = [...drimeNotes].filter((id) => live.has(id));
  const notArchived: string[] = [];
  for (const id of notionPages) {
    const p = await notion().getPage(id).catch(() => ({ archived: false }));
    if (!(p.archived || p.in_trash)) notArchived.push(id);
  }
  console.log(`cleanup: ${drimeNotes.size} Drime note(s) trashed, ${notionPages.size} Notion page(s) archived; leftovers: drime=${leftover.length} notion=${notArchived.length}`);
  expect(errors, "cleanup errors").toEqual([]);
  expect(leftover, "Drime notes still listed after cleanup").toEqual([]);
  expect(notArchived, "Notion pages not archived").toEqual([]);
});

test("options: set tokens via the UI, Test connection -> ✓ Drime (and ✓ Notion when a Notion token is available)", async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.url("options.html"));
  await page.fill("#drimeToken", env.DRIME_API_TOKEN!);
  await page.fill("#drimeWorkspaceId", String(Number(env.DRIME_WORKSPACE_ID) || 0));
  if (hasNotion) await page.fill("#notionToken", env.NOTION_TOKEN!);
  await expect(page.locator("#drimeSessionMode")).not.toBeChecked();
  await page.click("#test");
  await expect(page.locator("#result-drime")).toHaveText(/^✓ Drime: authenticated · \d+ note\(s\) visible$/, { timeout: 60_000 });
  if (hasNotion) await expect(page.locator("#result-notion")).toHaveText(/^✓ Notion: bot "/);
  else {
    await expect(page.locator("#result-notion")).toHaveText(/^✗ Notion: no token set/);
    test.info().annotations.push({ type: "partial", description: NO_NOTION });
  }
  await expect(page.locator("#drimeSaved")).toHaveText("✓ saved (hidden)");
  await expect(page.locator("#notionSaved")).toHaveText(hasNotion ? "✓ saved (hidden)" : "not set");
  await assertNoSecrets(page);
  await page.screenshot({ path: join(ASSETS_DIR, "options.png") });
  await page.close();
});

let notionSrc: { id: string; url: string; marker: string };
let drimeNoteUrl = "";

test("popup Page mode: published notion.site page -> Drime (no Notion token), verified via DrimeClient", async () => {
  // A row page of the published DB, read by the test straight from notion.site for comparison.
  const pub = new NotionPublicSource(PUBLIC_DB_URL);
  const dbPage = await pub.getPageById(pub.pageId);
  const row = dbPage.database!.rows.find((r) => r.hasBody && r.sourceId)!;
  const srcPage = await pub.getPageById(row.sourceId!);
  const texts = srcPage.blocks.map((b) => plainText(b.text).trim()).filter((t) => t.length > 3).slice(0, 3);
  expect(texts.length).toBeGreaterThan(0);
  const url = `https://thetechcruise.notion.site/${row.sourceId!.replace(/-/g, "")}`;

  const page = await ext.context.newPage();
  await page.goto(ext.url("popup.html"));
  await page.fill("#src", url);
  await expect(page.locator("#detected")).toHaveText(/→ Drime \(published site, no token needed\)/);
  await page.click("#go");
  const link = page.locator("#out.ok a");
  await expect(link).toBeVisible({ timeout: 120_000 });
  const href = (await link.getAttribute("href"))!;
  const noteId = href.split("/").pop()!;
  drimeNotes.add(noteId); // track before asserting
  expect(href).toMatch(/^https:\/\/app\.drime\.cloud\/dpages\/[0-9a-f-]{36}$/);
  if (!drimeNoteUrl) drimeNoteUrl = href;
  const note = await drime().getNote(noteId);
  expect(note.title).toBe(srcPage.title);
  for (const t of texts) expect(note.content_json, `Drime note carries "${t.slice(0, 40)}"`).toContain(JSON.stringify(t).slice(1, -1));

  // Store screenshot: the popup at 1280x800 on a neutral backdrop.
  await page.addStyleTag({ content: "html{background:#eef1f5;min-height:100vh} body{zoom:1.7;margin:70px auto!important;background:#fff;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.18)}" });
  await assertNoSecrets(page);
  await page.screenshot({ path: join(ASSETS_DIR, "popup.png") });
  await page.close();
});

test("popup Page mode: Notion (API) -> Drime, verified via DrimeClient", async () => {
  test.skip(!hasNotion, NO_NOTION);
  const marker = `${RUN} paragraph ${Math.random().toString(36).slice(2, 8)}`;
  const created = await notion().post("/pages", {
    parent: { page_id: sandboxId() },
    properties: { title: { title: [{ text: { content: `${RUN} source` } }] } },
    children: [
      { object: "block", type: "heading_2", heading_2: { rich_text: [{ type: "text", text: { content: "E2E heading" } }] } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: marker } }] } },
      { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ type: "text", text: { content: "bullet one" } }] } },
      { object: "block", type: "to_do", to_do: { checked: true, rich_text: [{ type: "text", text: { content: "done item" } }] } },
      { object: "block", type: "code", code: { language: "typescript", rich_text: [{ type: "text", text: { content: "const x = 1;" } }] } },
    ],
  });
  notionPages.add(created.id);
  notionSrc = { id: created.id, url: created.url, marker };

  const page = await ext.context.newPage();
  await page.goto(ext.url("popup.html"));
  await page.fill("#src", created.url);
  await expect(page.locator("#detected")).toHaveText(/→ Drime \(Notion API\)/);
  await expect(page.locator("#mode")).toHaveValue("page");
  await page.click("#go");
  const link = page.locator("#out.ok a");
  await expect(link).toBeVisible({ timeout: 120_000 });
  drimeNoteUrl = (await link.getAttribute("href"))!; // prefer this note for Drime -> Notion
  const noteId = drimeNoteUrl.split("/").pop()!;
  drimeNotes.add(noteId); // track before asserting
  expect(drimeNoteUrl).toMatch(/^https:\/\/app\.drime\.cloud\/dpages\/[0-9a-f-]{36}$/);

  const note = await drime().getNote(noteId);
  expect(note.title).toBe(`${RUN} source`);
  const content = JSON.parse(note.content_json);
  const types = content.map((b: any) => b.type);
  expect(types).toEqual(expect.arrayContaining(["heading", "paragraph", "bulletListItem", "checkListItem", "codeBlock"]));
  expect(note.content_json).toContain(marker);
  expect(note.content_json).toContain("const x = 1;");
  await page.close();
});

test("popup Page mode: Drime -> Notion into the sandbox, verified via the Notion API", async () => {
  test.skip(!hasNotion, NO_NOTION);
  expect(drimeNoteUrl).toBeTruthy();
  const page = await ext.context.newPage();
  await page.goto(ext.url("popup.html"));
  await page.fill("#src", drimeNoteUrl);
  await expect(page.locator("#detected")).toHaveText(/^Drime page .* → Notion$/);
  await page.fill("#parent", env.NOTION_TEST_PARENT!);
  await page.click("#go");
  const link = page.locator("#out.ok a");
  await expect(link).toBeVisible({ timeout: 120_000 });
  const url = (await link.getAttribute("href"))!;
  const id = dash(hex(url)!);
  notionPages.add(id); // track before any assertion so cleanup always sees it
  expect(url).toMatch(/^https:\/\/(www\.notion\.so|app\.notion\.com)\//);

  const p = await notion().getPage(id);
  expect(p.parent?.page_id?.replace(/-/g, "")).toBe(sandboxId().replace(/-/g, ""));
  expect(p.properties.title.title.map((t: any) => t.plain_text).join("")).toBe(`${RUN} source`);
  const kids = await notion().listChildren(id);
  const text = (b: any) => (b[b.type]?.rich_text ?? []).map((r: any) => r.plain_text).join("");
  expect(kids.map((b: any) => b.type)).toEqual(expect.arrayContaining(["heading_2", "paragraph", "bulleted_list_item", "to_do", "code"]));
  expect(kids.some((b: any) => text(b) === notionSrc.marker)).toBe(true);
  expect(kids.find((b: any) => b.type === "to_do")?.to_do?.checked).toBe(true);
  await page.close();
});

let firstRoot = "";

test("whole tree: real run of the published DB via job.html; rows carry __row_note", async () => {
  const job = await ext.context.newPage();
  await job.goto(ext.url(`job.html?src=${encodeURIComponent(PUBLIC_DB_URL)}&dry=0`));
  await expect(job.locator("#resume")).toHaveText("No saved progress for this page.");
  await job.click("#start");
  await expect(job.locator("#stats")).toHaveAttribute("data-state", /done|error/, { timeout: 400_000 });
  await trackFromStorage();
  await expect(job.locator("#stats")).toHaveAttribute("data-state", "done");
  const r = JSON.parse((await job.locator("#stats").getAttribute("data-result"))!);
  expect(r).toMatchObject({ dryRun: false, cancelled: false, pages: 1, databases: 1, rows: 8, rowBodies: 8, failures: [] });
  const rootLink = (await job.locator("#rootLink").getAttribute("href"))!;
  firstRoot = rootLink.split("/").pop()!;
  drimeNotes.add(firstRoot);
  expect(r.rootId).toBe(firstRoot);

  // Resume state persisted in chrome.storage.local, everything done.
  const states = await savedStates(ext.sw);
  const map = Object.values(states).find((m) => Object.values(m).some((e: any) => e.targetId === firstRoot))!;
  expect(map).toBeTruthy();
  expect(Object.values(map).every((e: any) => e.done)).toBe(true);
  const db = Object.values(map).find((e: any) => e.kind === "database") as any;
  expect(Object.values(map).filter((e: any) => e.kind === "row")).toHaveLength(8);

  // Verify in Drime: the database exists with 8 rows, each with a row-note body.
  const rows = await drime().listRows(db.targetId);
  expect(rows).toHaveLength(8);
  for (const row of rows) {
    const note = JSON.parse(row.values?.__row_note ?? "[]");
    expect(Array.isArray(note) && note.length > 0, `row ${row.id} has a __row_note body`).toBe(true);
  }
  const rootNote = await drime().getNote(firstRoot);
  expect(rootNote.content_json).toContain(db.targetId);

  await expect(job.locator("#resume")).toContainText("Saved progress: 10/10");
  await assertNoSecrets(job);
  await job.screenshot({ path: join(ASSETS_DIR, "job.png") });
  await job.close();
});

test("whole tree: Start fresh -> Cancel mid-run -> Resume reuses the same root note", async () => {
  const job = await ext.context.newPage();
  await job.goto(ext.url(`job.html?src=${encodeURIComponent(PUBLIC_DB_URL)}&dry=0`));
  await expect(job.locator("#resume")).toContainText("Saved progress: 10/10");
  await job.check("#fresh");
  await job.click("#start");
  // Cancel as soon as the root note exists (first page event), while row bodies are still loading.
  await expect(job.locator("#log div", { hasText: "• " })).toHaveCount(1, { timeout: 120_000 });
  await job.click("#cancel");
  await expect(job.locator("#stats")).toHaveAttribute("data-state", /cancelled|done|error/, { timeout: 120_000 });
  await trackFromStorage();
  const r1 = JSON.parse((await job.locator("#stats").getAttribute("data-result"))!);
  expect(r1.cancelled).toBe(true);
  expect(r1.databases).toBe(0);
  expect(r1.rootId).toMatch(/^[0-9a-f-]{36}$/);
  expect(r1.rootId).not.toBe(firstRoot); // fresh run = new root note
  drimeNotes.add(r1.rootId);
  await expect(job.locator("#log")).toContainText("Progress is saved");
  await expect(job.locator("#start")).toHaveText("Resume");

  // Resume: no new note for the root, database + rows built on the cancelled run's note.
  await job.click("#start");
  await expect(job.locator("#stats")).toHaveAttribute("data-state", /done|error/, { timeout: 400_000 });
  await trackFromStorage();
  await expect(job.locator("#stats")).toHaveAttribute("data-state", "done");
  const r2 = JSON.parse((await job.locator("#stats").getAttribute("data-result"))!);
  expect(r2).toMatchObject({ cancelled: false, pages: 0, databases: 1, rows: 8, rowBodies: 8, failures: [] });
  expect(r2.rootId).toBe(r1.rootId);
  await expect(job.locator("#log")).toContainText("Resuming:");
  await expect(job.locator("#log")).toContainText("(resumed)");
  await job.close();
});
