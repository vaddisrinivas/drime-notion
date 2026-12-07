/// <reference types="chrome" />
/**
 * Extension service worker — the extension's I/O shell over @drime-notion/core.
 *
 * Why this works where a plain web page can't:
 *   • Notion: host_permissions grant cross-origin fetch to api.notion.com and the
 *             public notion.site / notion.so endpoints (no CORS wall).
 *   • Drime:  the worker runs at a chrome-extension:// origin, NOT app.drime.cloud,
 *             so Laravel Sanctum does not force its stateful/CSRF path — the Bearer
 *             token is honoured exactly as it is from Node in the CLI.
 *
 * Messages (chrome.runtime.sendMessage):
 *   { action: "parse", input }            -> ParsedSource | null
 *   { action: "test" }                    -> { drime, notion } connection checks
 *   { action: "move", from, to, id, parent? } -> { ok, url } single page
 * Long jobs (chrome.runtime.connect({ name: "job" })):
 *   -> { action: "start", input, dryRun?, maxDepth? }   <- progress / done / error
 *   -> { action: "cancel" }
 * The open Port keeps the worker alive for the job's duration.
 */
import {
  NotionClient, NotionSource, NotionTarget, NotionPublicSource,
  DrimeClient, DrimeSource, DrimeTarget,
} from "@drime-notion/core";
import { parseSource, extractNotionId, type ParsedSource } from "./parse.ts";
import { migrateTree, type TreeSource, type ProgressEvent } from "./migrate.ts";
import { setDrimeSessionMode, hasDrimeSession, SESSION_TOKEN_PLACEHOLDER } from "./drime-session.ts";

export type Settings = {
  drimeToken?: string;
  drimeWorkspaceId?: number;
  notionToken?: string;
  drimeSessionMode?: boolean;
};

async function getSettings(): Promise<Settings> {
  const s = await chrome.storage.local.get(["drimeToken", "drimeWorkspaceId", "notionToken", "drimeSessionMode"]);
  return s as Settings;
}

function drimeClient(s: Settings): DrimeClient {
  setDrimeSessionMode(!!s.drimeSessionMode);
  const token = s.drimeSessionMode ? SESSION_TOKEN_PLACEHOLDER : (s.drimeToken ?? "");
  if (!token) throw new Error("No Drime token set — open Settings (or enable session mode).");
  return new DrimeClient({ token, workspaceId: Number(s.drimeWorkspaceId) || 0 });
}

/** Official API when a token exists and the URL isn't a published notion.site
 *  page; otherwise the public (no-token) scraper on the page's origin. */
function notionTreeSource(p: Extract<ParsedSource, { kind: "notion" }>, s: Settings): TreeSource & { label: string } {
  if (s.notionToken && !p.published) {
    const src = new NotionSource(new NotionClient({ token: s.notionToken }));
    return Object.assign(src, { label: "Notion API" });
  }
  const src = new NotionPublicSource(p.id, p.origin);
  return Object.assign(src, { label: `public ${p.origin}` });
}

function resolveSource(input: string): ParsedSource {
  const p = parseSource(input);
  if (!p) throw new Error(`Not a Notion or Drime page URL/id: ${input}`);
  return p;
}

// ---- connection test -------------------------------------------------------

type Check = { ok: boolean; detail: string };

async function testConnections(): Promise<{ drime: Check; notion: Check }> {
  const s = await getSettings();
  const drime: Check = await (async () => {
    try {
      if (s.drimeSessionMode && !(await hasDrimeSession())) return { ok: false, detail: "no app.drime.cloud session cookie — log in to Drime in this browser" };
      if (!s.drimeSessionMode && !s.drimeToken) return { ok: false, detail: "no token set" };
      const notes = await drimeClient(s).listNotes();
      return { ok: true, detail: `${notes.length} note(s) visible${s.drimeSessionMode ? " (session mode)" : ""}` };
    } catch (e: any) { return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }; }
  })();
  const notion: Check = await (async () => {
    if (!s.notionToken) return { ok: false, detail: "no token set (published notion.site pages still work without one)" };
    try {
      const res = await fetch("https://api.notion.com/v1/users/me", {
        headers: { Authorization: `Bearer ${s.notionToken}`, "Notion-Version": "2022-06-28" },
      });
      const j: any = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, detail: `${res.status}: ${j?.message ?? res.statusText}` };
      return { ok: true, detail: `bot "${j?.name ?? j?.bot?.workspace_name ?? "integration"}"` };
    } catch (e: any) { return { ok: false, detail: String(e?.message ?? e) }; }
  })();
  return { drime, notion };
}

// ---- single page -----------------------------------------------------------

type MoveMsg = { action: "move"; to?: "notion" | "drime"; id: string; parent?: string };

async function move(msg: MoveMsg): Promise<string> {
  const s = await getSettings();
  const src = resolveSource(msg.id);
  if (src.kind === "notion") {
    const page = await notionTreeSource(src, s).getPageById(src.id);
    return (await new DrimeTarget(drimeClient(s)).writePage(page)).url;
  }
  if (!s.notionToken) throw new Error("No Notion token set — open Settings.");
  const parentId = msg.parent ? extractNotionId(msg.parent) : undefined;
  if (!parentId) throw new Error("Drime → Notion needs a Notion parent page URL/id (shared with your integration).");
  const page = await new DrimeSource(drimeClient(s)).getPage(src.id);
  return (await new NotionTarget(new NotionClient({ token: s.notionToken }), parentId).writePage(page)).url;
}

// ---- tree job over a Port ----------------------------------------------------

export type JobStart = { action: "start"; input: string; dryRun?: boolean; maxDepth?: number; delayMs?: number };
export type JobOut =
  | { type: "progress"; event: ProgressEvent }
  | { type: "done"; result: Awaited<ReturnType<typeof migrateTree>> }
  | { type: "error"; error: string };

function runJob(port: chrome.runtime.Port) {
  let cancelled = false;
  let running = false;
  const post = (m: JobOut) => { try { port.postMessage(m); } catch { cancelled = true; /* page closed */ } };
  port.onDisconnect.addListener(() => { cancelled = true; });
  port.onMessage.addListener(async (m: JobStart | { action: "cancel" }) => {
    if (m?.action === "cancel") { cancelled = true; return; }
    if (m?.action !== "start" || running) return;
    running = true;
    try {
      const s = await getSettings();
      const src = resolveSource(m.input);
      if (src.kind !== "notion") throw new Error("Whole-tree mode migrates Notion → Drime; paste a Notion page URL/id.");
      const source = notionTreeSource(src, s);
      const drime = m.dryRun ? undefined : drimeClient(s);
      post({ type: "progress", event: { type: "log", depth: 0, line: `${m.dryRun ? "Dry run (read-only)" : "Migrating"} from ${source.label}` } });
      const result = await migrateTree(source, drime, src.id, {
        dryRun: !!m.dryRun,
        maxDepth: m.maxDepth,
        delayMs: m.delayMs,
        shouldCancel: () => cancelled,
        onProgress: (event) => post({ type: "progress", event }),
      });
      post({ type: "done", result });
    } catch (e: any) {
      post({ type: "error", error: String(e?.message ?? e) });
    } finally { running = false; }
  });
}

chrome.runtime.onConnect.addListener((port) => { if (port.name === "job") runJob(port); });

chrome.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  switch (msg?.action) {
    case "parse":
      sendResponse(parseSource(String(msg.input ?? "")));
      return false;
    case "test":
      testConnections().then(sendResponse, (e) => sendResponse({ error: String(e?.message ?? e) }));
      return true;
    case "move":
      move(msg)
        .then((url) => sendResponse({ ok: true, url }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
      return true; // async reply
  }
  return false;
});
