// Offline unit tests for the extension's pure modules + the Notion OAuth flow
// (extension side, exchange worker, and the CLI `notion-login`) against a fake
// Notion OAuth server. Run: npm run test:unit -w @drime-notion/extension
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DrimeClient, migrateTree, memoryStore, type IRPage, type IRBlock } from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { chromeStore, stateKey, savedProgress, type KV } from "../../packages/extension/src/chrome-store.ts";
import { buildAuthorizeUrl, parseCallback, exchangeCode, runNotionOAuth, validateExchangeUrl } from "../../packages/extension/src/notion-oauth.ts";
import worker, { type Env } from "../../packages/extension/oauth-exchange/worker.ts";
import { notionLogin, upsertEnv } from "../../packages/cli/src/commands/notion-login.ts";
import { startFakeNotionOAuth, followAuthorize } from "./fake-notion-oauth.ts";

// ---- chrome.storage-backed StateStore (resume) --------------------------------

function fakeKV(): KV & { data: Record<string, any> } {
  const data: Record<string, any> = {};
  return {
    data,
    async get(keys) { const out: Record<string, any> = {}; for (const k of [keys].flat()) if (k in data) out[k] = structuredClone(data[k]); return out; },
    async set(items) { for (const [k, v] of Object.entries(items)) data[k] = structuredClone(v); },
    async remove(keys) { for (const k of [keys].flat()) delete data[k]; },
  };
}

test("stateKey is per workspace + normalized root id", () => {
  assert.equal(stateKey(0, "5b4fb809-1de6-4d39-9bd4-8ce6713489d7"), "migrate-state:0:5b4fb8091de64d399bd48ce6713489d7");
  assert.notEqual(stateKey(1, "abc"), stateKey(2, "abc"));
});

const para = (t: string): IRBlock => ({ type: "paragraph", text: [{ text: t }] });
const child = (id: string, t: string): IRBlock => ({ type: "child_page", sourceId: id, text: [{ text: t }] });
const pages: Record<string, IRPage> = {
  root: { title: "Root", blocks: [para("r"), child("a", "A"), child("b", "B")] },
  a: { title: "A", blocks: [para("a")] },
  b: { title: "B", blocks: [para("b")] },
};
const src = { async getPageById(id: string) { return structuredClone(pages[id]); } };

test("chromeStore: cancelled tree migration resumes without duplicate notes", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const kv = fakeKV();
  const key = stateKey(0, "root");
  const client = new DrimeClient({ token: "t", retryBaseMs: 0 });
  let seen = 0;
  const first = await migrateTree(src, client, "root", {
    delayMs: 0, store: chromeStore(key, kv), isCancelled: () => seen >= 1, onEvent: (e) => { if (e.type === "page") seen++; },
  });
  assert.equal(first.cancelled, true);
  const saved = await savedProgress(key, kv);
  assert.ok(saved.entries >= 1 && saved.done < saved.entries, `partial progress saved: ${JSON.stringify(saved)}`);
  const second = await migrateTree(src, client, "root", { delayMs: 0, store: chromeStore(key, kv) });
  assert.equal(second.cancelled, false);
  assert.equal(second.rootId, first.rootId, "resume reuses the root note");
  assert.equal([...fake.notes.values()].filter((n) => !n.deleted).length, 3);
  assert.equal((await savedProgress(key, kv)).done, 3);
  await chromeStore(key, kv).clear();
  assert.equal((await savedProgress(key, kv)).entries, 0);
});

test("cancel during row-body loading: core reports it and the database is rebuilt on resume", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const { freezeOnCancel } = await import("../../packages/extension/src/chrome-store.ts");
  const rows = ["r1", "r2", "r3"].map((id) => ({ title: id, cells: {}, sourceId: id, hasBody: true }));
  const mk = (): any => ({
    title: "DB page", blocks: [para("intro")],
    database: { title: "DB", sourceId: "db1", properties: [{ name: "Name", type: "title" }], rows: structuredClone(rows) },
  });
  let cancel = false;
  const dbSrc = { async getPageById(id: string): Promise<IRPage> {
    if (id === "root") return mk();
    cancel = true; // user clicks Cancel while row bodies load
    return { title: id, blocks: [para(`body ${id}`)] };
  } };
  const client = new DrimeClient({ token: "t", retryBaseMs: 0 });
  const kv = fakeKV(); const key = stateKey(0, "root");
  // Core itself reports the cancel and leaves the page resumable (regression for the old gap):
  const rawStore = memoryStore();
  const raw = await migrateTree(dbSrc, client, "root", { delayMs: 0, store: rawStore, isCancelled: () => cancel });
  assert.equal(raw.cancelled, true);
  assert.equal(raw.databases, 0);
  assert.notEqual(rawStore.data.root?.done, true, "page not marked done without its database");
  cancel = false;
  const first = await migrateTree(dbSrc, client, "root", { delayMs: 0, store: freezeOnCancel(chromeStore(key, kv), () => cancel), isCancelled: () => cancel });
  assert.equal(first.databases, 0);
  const saved = await chromeStore(key, kv).load();
  assert.equal(saved.root?.done, false, "root left resumable");
  cancel = false;
  const dbSrc2 = { getPageById: async (id: string): Promise<IRPage> => (id === "root" ? mk() : { title: id, blocks: [para(`body ${id}`)] }) };
  const second = await migrateTree(dbSrc2, client, "root", { delayMs: 0, store: chromeStore(key, kv) });
  assert.equal(second.rootId, first.rootId);
  assert.equal(second.databases, 1);
  assert.equal(second.rowBodies, 3);
});

// ---- session-mode request shape ------------------------------------------------

test("sessionInit strips Authorization, adds XSRF + XHR headers, includes credentials", async () => {
  // drime-session.ts references chrome.* only inside functions; stub the global for import.
  (globalThis as any).chrome ??= { cookies: { get: async () => null } };
  const { sessionInit } = await import("../../packages/extension/src/drime-session.ts");
  const init = sessionInit({ method: "POST", headers: { Authorization: "Bearer x", Accept: "application/json" } }, "tok%3D");
  const h = new Headers(init.headers);
  assert.equal(h.get("authorization"), null);
  assert.equal(h.get("x-xsrf-token"), "tok%3D");
  assert.equal(h.get("x-requested-with"), "XMLHttpRequest");
  assert.equal(h.get("accept"), "application/json");
  assert.equal(init.credentials, "include");
  assert.equal(init.method, "POST");
  // DrimeClient in session mode sends no Authorization header at all.
  const seen: Headers[] = [];
  const c = new DrimeClient({ auth: "session", token: "", retryBaseMs: 0, fetch: (async (_u: any, i: any) => { seen.push(new Headers(i.headers)); return new Response("[]", { status: 200 }); }) as typeof fetch });
  await c.listNotes();
  assert.equal(seen[0].get("authorization"), null);
});

// ---- Notion OAuth: extension side ---------------------------------------------

const CLIENT = { clientId: "cid-123", clientSecret: "shh-secret" };
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const EXT_REDIRECT = "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/notion";

test("buildAuthorizeUrl / parseCallback / validateExchangeUrl", () => {
  const u = new URL(buildAuthorizeUrl({ clientId: "cid", redirectUri: EXT_REDIRECT, state: "s1" }));
  assert.equal(u.origin + u.pathname, "https://api.notion.com/v1/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), "cid");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("owner"), "user");
  assert.equal(u.searchParams.get("redirect_uri"), EXT_REDIRECT);
  assert.equal(u.searchParams.get("state"), "s1");
  assert.throws(() => buildAuthorizeUrl({ clientId: "", redirectUri: EXT_REDIRECT, state: "s" }), /client id/);
  assert.equal(parseCallback(`${EXT_REDIRECT}?code=c1&state=s1`, "s1"), "c1");
  assert.throws(() => parseCallback(`${EXT_REDIRECT}?code=c1&state=evil`, "s1"), /state mismatch/);
  assert.throws(() => parseCallback(`${EXT_REDIRECT}?error=access_denied&state=s1`, "s1"), /access_denied/);
  assert.throws(() => validateExchangeUrl("http://evil.example/x"), /https/);
  assert.ok(validateExchangeUrl("http://localhost:8787/exchange"));
});

/** fetch that routes to the exchange worker as the extension would call it. */
const viaWorker = (env: Env): typeof fetch => (async (url: any, init: any) =>
  worker.fetch(new Request(String(url), { ...init, headers: { ...(init?.headers ?? {}), Origin: EXT_ORIGIN } }), env)) as typeof fetch;

test("extension OAuth flow end-to-end: authorize -> callback -> exchange worker -> fake Notion", async (t) => {
  const fake = await startFakeNotionOAuth(CLIENT); t.after(fake.close);
  const env: Env = { NOTION_OAUTH_CLIENT_ID: CLIENT.clientId, NOTION_OAUTH_CLIENT_SECRET: CLIENT.clientSecret, ALLOWED_ORIGINS: EXT_ORIGIN, NOTION_TOKEN_URL: fake.tokenUrl };
  let launched = "";
  const tok = await runNotionOAuth(
    { clientId: CLIENT.clientId, exchangeUrl: "https://exchange.example.workers.dev/exchange", authorizeUrl: fake.authorizeUrl },
    { redirectUri: EXT_REDIRECT, launch: async (url) => { launched = url; return followAuthorize(url); }, fetch: viaWorker(env) },
  );
  assert.equal(tok.accessToken, fake.accessToken);
  assert.equal(tok.workspaceName, "Fake Workspace");
  assert.equal(new URL(launched).searchParams.get("redirect_uri"), EXT_REDIRECT);
  // the secret was sent by the worker (Basic auth), never by the extension
  assert.equal(fake.tokenCalls.length, 1);
  assert.match(fake.tokenCalls[0].auth, /^Basic /);
  assert.equal(fake.tokenCalls[0].body.redirect_uri, EXT_REDIRECT);
  // code is single-use: replaying it fails cleanly
  await assert.rejects(exchangeCode("https://exchange.example.workers.dev/exchange", fake.issued[0].code, EXT_REDIRECT, viaWorker(env)), /invalid_grant/);
});

test("extension OAuth: user denies -> clear error, no exchange", async (t) => {
  const fake = await startFakeNotionOAuth({ ...CLIENT, deny: true }); t.after(fake.close);
  const env: Env = { NOTION_OAUTH_CLIENT_ID: CLIENT.clientId, NOTION_OAUTH_CLIENT_SECRET: CLIENT.clientSecret, ALLOWED_ORIGINS: EXT_ORIGIN, NOTION_TOKEN_URL: fake.tokenUrl };
  await assert.rejects(runNotionOAuth(
    { clientId: CLIENT.clientId, exchangeUrl: "https://x.example/exchange", authorizeUrl: fake.authorizeUrl },
    { redirectUri: EXT_REDIRECT, launch: followAuthorize, fetch: viaWorker(env) },
  ), /access_denied/);
  assert.equal(fake.tokenCalls.length, 0);
});

test("exchange worker: rejects unknown origins, foreign redirect URIs, and wrong secrets", async (t) => {
  const fake = await startFakeNotionOAuth(CLIENT); t.after(fake.close);
  const env: Env = { NOTION_OAUTH_CLIENT_ID: CLIENT.clientId, NOTION_OAUTH_CLIENT_SECRET: CLIENT.clientSecret, ALLOWED_ORIGINS: EXT_ORIGIN, NOTION_TOKEN_URL: fake.tokenUrl };
  const post = (body: unknown, origin = EXT_ORIGIN, e = env) => worker.fetch(new Request("https://w.example/exchange", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }), e);
  assert.equal((await post({ code: "c", redirect_uri: EXT_REDIRECT }, "https://evil.example")).status, 403);
  assert.equal((await post({ code: "c", redirect_uri: "https://evil.example/cb" })).status, 400);
  assert.equal((await post({})).status, 400);
  const pre = await worker.fetch(new Request("https://w.example/exchange", { method: "OPTIONS", headers: { Origin: EXT_ORIGIN } }), env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), EXT_ORIGIN);
  const code = new URL(await followAuthorize(buildAuthorizeUrl({ clientId: CLIENT.clientId, redirectUri: EXT_REDIRECT, state: "s", authorizeUrl: fake.authorizeUrl }))).searchParams.get("code");
  const bad = await post({ code, redirect_uri: EXT_REDIRECT }, EXT_ORIGIN, { ...env, NOTION_OAUTH_CLIENT_SECRET: "wrong" });
  assert.equal(bad.status, 401);
});

// ---- Notion OAuth: CLI `notion-login` -----------------------------------------

test("upsertEnv replaces or appends a key, keeping other lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dn-env-"));
  const f = join(dir, ".env");
  await writeFile(f, "A=1\nNOTION_TOKEN=old\nB=2\n");
  await upsertEnv(f, "NOTION_TOKEN", "new");
  assert.equal(await readFile(f, "utf8"), "A=1\nNOTION_TOKEN=new\nB=2\n");
  await upsertEnv(f, "C", "3");
  assert.equal(await readFile(f, "utf8"), "A=1\nNOTION_TOKEN=new\nB=2\nC=3\n");
});

test("notionLogin: localhost callback + code exchange against a fake Notion; saves NOTION_TOKEN", async (t) => {
  const fake = await startFakeNotionOAuth(CLIENT); t.after(fake.close);
  const dir = await mkdtemp(join(tmpdir(), "dn-login-"));
  const envFile = join(dir, ".env");
  await writeFile(envFile, "DRIME_API_TOKEN=keep-me\n");
  const lines: string[] = [];
  const res = await notionLogin({
    ...CLIENT, port: 0, envFile, authorizeUrl: fake.authorizeUrl, tokenUrl: fake.tokenUrl, log: (l) => lines.push(l),
    // the "browser": follow Notion's redirect to our localhost callback
    open: async (url) => { const cb = await followAuthorize(url); const r = await fetch(cb); assert.equal(r.status, 200); },
  });
  assert.equal(res.workspaceName, "Fake Workspace");
  assert.match(res.redirectUri, /^http:\/\/localhost:\d+\/callback$/);
  const env = await readFile(envFile, "utf8");
  assert.ok(env.includes("DRIME_API_TOKEN=keep-me"));
  assert.ok(env.includes(`NOTION_TOKEN=${fake.accessToken}`));
  assert.ok(!lines.join("\n").includes(fake.accessToken), "token never logged");
});

test("notionLogin: forged callback (wrong state) is rejected", async (t) => {
  const fake = await startFakeNotionOAuth(CLIENT); t.after(fake.close);
  const dir = await mkdtemp(join(tmpdir(), "dn-login-"));
  await assert.rejects(notionLogin({
    ...CLIENT, port: 0, envFile: join(dir, ".env"), authorizeUrl: fake.authorizeUrl, tokenUrl: fake.tokenUrl, log: () => {},
    open: async (url) => { const cb = new URL(await followAuthorize(url)); cb.searchParams.set("state", "forged"); await fetch(cb); },
  }), /State mismatch/);
  assert.equal(fake.tokenCalls.length, 0);
});

test("CLI wiring: `drime-notion notion-login --no-open` subprocess completes the flow", async (t) => {
  const fake = await startFakeNotionOAuth(CLIENT); t.after(fake.close);
  const dir = await mkdtemp(join(tmpdir(), "dn-cli-"));
  const cli = new URL("../../packages/cli/src/cli.ts", import.meta.url).pathname;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [cli, "notion-login", "--no-open", "--port", String(port), "--dotenv", join(dir, ".env")], {
    cwd: dir,
    env: { PATH: process.env.PATH, NOTION_OAUTH_CLIENT_ID: CLIENT.clientId, NOTION_OAUTH_CLIENT_SECRET: CLIENT.clientSecret, NOTION_OAUTH_AUTHORIZE_URL: fake.authorizeUrl, NOTION_OAUTH_TOKEN_URL: fake.tokenUrl },
  });
  let err = "", out = "";
  child.stdout.on("data", (d) => (out += d));
  const exited = new Promise<number>((r) => child.on("exit", (c) => r(c ?? -1)));
  const authUrl = await new Promise<string>((resolve, reject) => {
    child.stderr.on("data", (d) => { err += d; const m = /(http:\/\/127\.0\.0\.1:\d+\/v1\/oauth\/authorize\S+)/.exec(err); if (m) resolve(m[1]); });
    setTimeout(() => reject(new Error(`no authorize URL printed: ${err}`)), 15000);
  });
  const cb = await followAuthorize(authUrl);
  assert.equal(new URL(cb).port, String(port));
  assert.equal((await fetch(cb)).status, 200);
  assert.equal(await exited, 0, err + out);
  assert.match(err, /Connected to Notion workspace "Fake Workspace"/);
  assert.ok(!(err + out).includes(fake.accessToken));
  assert.ok((await readFile(join(dir, ".env"), "utf8")).includes(`NOTION_TOKEN=${fake.accessToken}`));
});

test("parseSource accepts the app.notion.com/p/<slug>-<id> URLs the Notion API now returns", async () => {
  const { parseSource } = await import("../../packages/extension/src/parse.ts");
  const p = parseSource("https://app.notion.com/p/dn-e2e-source-2c4a1b2c3d4e4f5a8b9c0d1e2f3a4b5c");
  assert.deepEqual(p && { kind: p.kind, id: p.id }, { kind: "notion", id: "2c4a1b2c-3d4e-4f5a-8b9c-0d1e2f3a4b5c" });
  assert.equal(parseSource("https://www.notion.so/Page-2c4a1b2c3d4e4f5a8b9c0d1e2f3a4b5c")?.kind, "notion");
});
