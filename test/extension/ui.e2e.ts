/**
 * Real-browser UI tests that need NO credentials (CI-safe): the extension
 * loads, Settings renders and reports missing tokens, the popup detects
 * sources, and a whole-tree DRY RUN of a published Notion database runs
 * end-to-end through popup -> job.html -> service worker -> core migrateTree
 * against the real public notion.site endpoint (read-only; never touches Drime).
 */
import { test, expect } from "@playwright/test";
import { launchExtension, PUBLIC_DB_URL, type Ext } from "./fixtures.ts";

let ext: Ext;
test.beforeAll(async () => { ext = await launchExtension(); });
test.afterAll(async () => { await ext?.close(); });

test("extension loads: MV3 service worker + manifest", async () => {
  const m = await ext.sw.evaluate(() => chrome.runtime.getManifest());
  expect(m.manifest_version).toBe(3);
  expect(m.permissions).toEqual(expect.arrayContaining(["storage", "identity"]));
});

test("options: no tokens -> Test connection reports ✗ for both", async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.url("options.html"));
  await expect(page.locator("#drimeSaved")).toHaveText("not set");
  await expect(page.locator("#notionSaved")).toHaveText("not set");
  await expect(page.locator("#drimeSessionMode")).not.toBeChecked(); // session mode OFF by default
  await page.click("#test");
  await expect(page.locator("#result-drime")).toHaveText(/✗ Drime: no token set/);
  await expect(page.locator("#result-notion")).toHaveText(/✗ Notion: no token set/);
  await expect(page.locator("#redirectUri")).toHaveText(new RegExp(`^https://${ext.id}\\.chromiumapp\\.org/notion$`));
  await page.close();
});

test("popup: detects Notion / Drime / invalid sources and adapts the form", async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.url("popup.html"));
  await page.fill("#src", PUBLIC_DB_URL);
  await expect(page.locator("#detected")).toHaveText(/Notion page 5b4fb8091de64d399bd48ce6713489d7 → Drime \(published site/);
  await expect(page.locator("#parentWrap")).toBeHidden();
  await page.fill("#src", "https://app.drime.cloud/dpages/0c6f3e3a-1d2b-4c5d-8e9f-0a1b2c3d4e5f");
  await expect(page.locator("#detected")).toHaveText(/Drime page 0c6f3e3a-.* → Notion/);
  await expect(page.locator("#parentWrap")).toBeVisible();
  await expect(page.locator("#mode option[value=tree]")).toBeDisabled();
  await page.fill("#src", "https://example.com/nope");
  await expect(page.locator("#detected")).toHaveText(/not a Notion or Drime page/);
  await expect(page.locator("#warn")).toContainText("No Drime token set");
  await page.close();
});

test("whole-tree dry run of the published DB via popup -> job.html: 1 page, 1 database, 8 rows, 8 row bodies", async () => {
  const popup = await ext.context.newPage();
  await popup.goto(ext.url("popup.html"));
  await popup.fill("#src", PUBLIC_DB_URL);
  await popup.selectOption("#mode", "tree");
  await popup.check("#dryRun");
  await expect(popup.locator("#go")).toHaveText("Open dry run");
  const [job] = await Promise.all([ext.context.waitForEvent("page"), popup.click("#go")]);
  await job.waitForLoadState();
  expect(job.url()).toContain("job.html");
  await expect(job.locator("#stats")).toHaveAttribute("data-state", "done", { timeout: 180_000 });
  const r = JSON.parse((await job.locator("#stats").getAttribute("data-result"))!);
  expect(r).toMatchObject({ dryRun: true, cancelled: false, pages: 1, databases: 1, rows: 8, rowBodies: 8, failures: [] });
  await expect(job.locator("#stats")).toHaveText(/Dry run complete: 1 page\(s\) · 1 database\(s\) · 8 row\(s\) · 8 row bodies/);
  // dry runs save no resume state
  const states = await ext.sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith("migrate-state:")));
  expect(states).toEqual([]);
  await job.close();
  await popup.close().catch(() => {});
});
