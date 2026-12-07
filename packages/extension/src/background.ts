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
 *   { action: "parse", input }                 -> ParsedSource | null
 *   { action: "test" }                         -> { drime, notion } connection checks
 *   { action: "move", id, parent? }            -> { ok, url } single page
 *   { action: "progress", input }              -> saved resume state for a tree root
 *   { action: "forget", input }                -> drop saved resume state
 *   { action: "notionOAuth" }                  -> { ok, workspace } (stores notionToken)
 * Long jobs (chrome.runtime.connect({ name: "job" })):
 *   -> { action: "start", input, dryRun?, fresh?, maxDepth? }  <- event / done / error
 *   -> { action: "cancel" }
 * The open Port keeps the worker alive for the job's duration.
 */
import {
  NotionClient, NotionSource, NotionTarget, NotionPublicSource,
  DrimeClient, DrimeSource, DrimeTarget, migrateTree,
  type TreeSource, type MigrateEvent, type MigrateResult,
} from "@drime-notion/core";
import { parseSource, extractNotionId, type ParsedSource } from "./parse.ts";
import { sessionDrimeClient, sessionFetch, hasDrimeSession } from "./drime-session.ts";
import { chromeStore, stateKey, savedProgress, freezeOnCancel } from "./chrome-store.ts";
import { runNotionOAuth } from "./notion-oauth.ts";

export type Settings = {
  drimeToken?: string;
  drimeWorkspaceId?: number;
  notionToken?: string;
  drimeSessionMode?: boolean;
  notionOAuthClientId?: string;
  notionOAuthExchangeUrl?: string;
};

const SETTING_KEYS = ["drimeToken", "drimeWorkspaceId", "notionToken", "drimeSessionMode", "notionOAuthClientId", "notionOAuthExchangeUrl"];

async function getSettings(): Promise<Settings> {
  return (await chrome.storage.local.get(SETTING_KEYS)) as Settings;
}

function drimeClient(s: Settings): DrimeClient {
  const ws = Number(s.drimeWorkspaceId) || 0;
  if (s.drimeSessionMode) return sessionDrimeClient(ws);
  if (!s.drimeToken) throw new Error("No Drime token set — open Settings.");
  return new DrimeClient({ token: s.drimeToken, workspaceId: ws });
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

async function rootKey(input: string): Promise<string> {
  const s = await getSettings();
  const p = resolveSource(input);
  return stateKey(Number(s.drimeWorkspaceId) || 0, p.id);
}

// ---- connection test -------------------------------------------------------

type Check = { ok: boolean; detail: string };

async function testConnections(): Promise<{ drime: Check; notion: Check }> {
  const s = await getSettings();
  const drime: Check = await (async () => {
    try {
      if (s.drimeSessionMode && !(await hasDrimeSession())) return { ok: false, detail: "session mode: no app.drime.cloud XSRF cookie — log in to Drime in this browser" };
      if (!s.drimeSessionMode && !s.drimeToken) return { ok: false, detail: "no token set" };
      // NOTE: GET /v1/notes answers 200 {notes: []} even to anonymous callers,
      // so it cannot prove auth. /users/me is 401 unless authenticated.
      const client = drimeClient(s);
      const f = s.drimeSessionMode ? sessionFetch : fetch;
      const me = await f(`${client.base}/users/me`, { headers: { Accept: "application/json", ...(s.drimeSessionMode ? {} : { Authorization: `Bearer ${s.drimeToken}` }) } });
      if (!me.ok) {
        const j: any = await me.json().catch(() => ({}));
        return { ok: false, detail: `${me.status}: ${j?.message ?? me.statusText}${s.drimeSessionMode ? " (session mode: not logged in, or Drime ignores the cookie session for extension requests)" : " — check the token"}` };
      }
      const notes = await client.listNotes();
      return { ok: true, detail: `authenticated · ${notes.length} note(s) visible${s.drimeSessionMode ? " (session mode)" : ""}` };
    } catch (e: any) { return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }; }
  })();
  const notion: Check = await (async () => {
    if (!s.notionToken) return { ok: false, detail: "no token set (published notion.site pages still work without one)" };
    try {
      const j = await new NotionClient({ token: s.notionToken }).me();
      return { ok: true, detail: `bot "${j?.name ?? j?.bot?.workspace_name ?? "integration"}"` };
    } catch (e: any) { return { ok: false, detail: String(e?.message ?? e).split("\n")[0].slice(0, 200) }; }
  })();
  return { drime, notion };
}

// ---- single page -----------------------------------------------------------

type MoveMsg = { action: "move"; id: string; parent?: string };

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

// ---- Notion OAuth ----------------------------------------------------------

async function notionOAuth(): Promise<{ ok: true; workspace?: string }> {
  const s = await getSettings();
  if (!s.notionOAuthClientId || !s.notionOAuthExchangeUrl) throw new Error("Set the Notion OAuth client id and token-exchange URL first.");
  if (!chrome.identity?.launchWebAuthFlow) throw new Error("chrome.identity is unavailable in this browser.");
  const tok = await runNotionOAuth(
    { clientId: s.notionOAuthClientId, exchangeUrl: s.notionOAuthExchangeUrl },
    { redirectUri: chrome.identity.getRedirectURL("notion"), launch: (url) => chrome.identity.launchWebAuthFlow({ url, interactive: true }) },
  );
  await chrome.storage.local.set({ notionToken: tok.accessToken, notionWorkspaceName: tok.workspaceName ?? "" });
  return { ok: true, workspace: tok.workspaceName };
}

// ---- tree job over a Port ----------------------------------------------------

export type JobStart = { action: "start"; input: string; dryRun?: boolean; fresh?: boolean; maxDepth?: number; delayMs?: number };
export type JobOut =
  | { type: "event"; event: MigrateEvent }
  | { type: "done"; result: Omit<MigrateResult, "idMap"> & { stateKey?: string } }
  | { type: "error"; error: string };

/** Placeholder client for dry runs (core's migrateTree never calls Drime when dryRun). */
const DRY_CLIENT = () => new DrimeClient({ token: "dry-run", auth: "bearer", fetch: () => Promise.reject(new Error("dry run must not call Drime")) });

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
      const drime = m.dryRun ? DRY_CLIENT() : drimeClient(s);
      const key = stateKey(Number(s.drimeWorkspaceId) || 0, src.id);
      const store = chromeStore(key);
      if (m.fresh && !m.dryRun) await store.clear();
      const prior = m.dryRun ? undefined : await savedProgress(key);
      post({ type: "event", event: { type: "log", depth: 0, line: `${m.dryRun ? "Dry run (read-only)" : "Migrating"} from ${source.label}` } });
      if (prior?.entries) post({ type: "event", event: { type: "log", depth: 0, line: `Resuming: ${prior.done}/${prior.entries} item(s) already done (saved ${prior.savedAt})` } });
      const { idMap: _ignored, ...result } = await migrateTree(source, drime, src.id, {
        dryRun: !!m.dryRun,
        maxDepth: m.maxDepth,
        delayMs: m.delayMs,
        store: m.dryRun ? undefined : freezeOnCancel(store, () => cancelled),
        isCancelled: () => cancelled,
        onEvent: (event) => post({ type: "event", event }),
      });
      // A cancel can be swallowed inside core (see freezeOnCancel); report what the user asked for.
      result.cancelled ||= cancelled;
      post({ type: "done", result: { ...result, stateKey: m.dryRun ? undefined : key } });
    } catch (e: any) {
      post({ type: "error", error: String(e?.message ?? e) });
    } finally { running = false; }
  });
}

chrome.runtime.onConnect.addListener((port) => { if (port.name === "job") runJob(port); });

const reply = <T>(p: Promise<T>, sendResponse: (r: any) => void) => {
  p.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true; // async reply
};

chrome.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  switch (msg?.action) {
    case "parse":
      sendResponse(parseSource(String(msg.input ?? "")));
      return false;
    case "test":
      return reply(testConnections(), sendResponse);
    case "move":
      return reply(move(msg).then((url) => ({ ok: true, url })), sendResponse);
    case "progress":
      return reply(rootKey(String(msg.input ?? "")).then((k) => savedProgress(k)), sendResponse);
    case "forget":
      return reply(rootKey(String(msg.input ?? "")).then((k) => chromeStore(k).clear()).then(() => ({ ok: true })), sendResponse);
    case "notionOAuth":
      return reply(notionOAuth(), sendResponse);
  }
  return false;
});
