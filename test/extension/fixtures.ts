/**
 * Real-browser harness: launches Chromium with the unpacked extension from
 * packages/extension/dist (build first: npm run build -w @drime-notion/extension).
 * Headless by default (new headless mode supports extensions); HEADED=1 to watch.
 */
import { chromium, type BrowserContext, type Worker } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXT_DIR = fileURLToPath(new URL("../../packages/extension/dist", import.meta.url));
export const ASSETS_DIR = fileURLToPath(new URL("../../packages/extension/store-assets", import.meta.url));
export const PUBLIC_DB_URL = "https://thetechcruise.notion.site/5b4fb8091de64d399bd48ce6713489d7";

export type Ext = { context: BrowserContext; sw: Worker; id: string; url: (p: string) => string; close: () => Promise<void> };

export async function launchExtension(): Promise<Ext> {
  if (!existsSync(join(EXT_DIR, "manifest.json"))) throw new Error(`build the extension first: ${EXT_DIR} missing`);
  const userDataDir = await mkdtemp(join(tmpdir(), "dn-e2e-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: !process.env.HEADED,
    viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker");
  const id = new URL(sw.url()).host;
  return {
    context, sw, id,
    url: (p) => `chrome-extension://${id}/${p}`,
    close: async () => { await context.close(); await rm(userDataDir, { recursive: true, force: true }); },
  };
}

/** Read chrome.storage.local keys from the worker (values stay in the test process). */
export async function storageGet(sw: Worker, keys: string[] | null): Promise<Record<string, any>> {
  return sw.evaluate((k) => chrome.storage.local.get(k as any) as unknown as Promise<Record<string, any>>, keys);
}

/** Saved migration state maps (key -> IdMap) from chrome.storage.local. */
export async function savedStates(sw: Worker): Promise<Record<string, Record<string, any>>> {
  const all = await storageGet(sw, null);
  const out: Record<string, Record<string, any>> = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith("migrate-state:")) out[k] = (v as any)?.map ?? {};
  return out;
}
