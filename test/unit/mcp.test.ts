// Scripted MCP client: spawns packages/mcp/src/server.ts over stdio and speaks JSON-RPC.
// Offline: only exercises protocol + argument validation + the (credential-less) doctor.
// Set MCP_LIVE_MIGRATE_URL (and DRIME_API_TOKEN) to also run a real migrate dry-run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Run from an empty temp dir so the CLI's .env loader cannot pick up real tokens.
const SERVER = resolve("packages/mcp/src/server.ts");
const EMPTY_CWD = mkdtempSync(join(tmpdir(), "dn-mcp-"));

function client(env: Record<string, string | undefined> = {}) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: EMPTY_CWD, env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "inherit"],
  });
  const waiters = new Map<number, (m: any) => void>();
  createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); waiters.get(m.id)?.(m); });
  let id = 0;
  return {
    call(method: string, params?: unknown): Promise<any> {
      const myId = ++id;
      return new Promise((res) => { waiters.set(myId, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n"); });
    },
    notify(method: string) { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); },
    close() { child.stdin.end(); },
  };
}

test("MCP: initialize, tools/list, doctor, migrate dry-run default", async () => {
  const c = client({ DRIME_API_TOKEN: "", NOTION_TOKEN: "" });
  try {
    const init = await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "drime-notion");
    assert.ok(init.result.capabilities.tools);
    c.notify("notifications/initialized");

    const list = await c.call("tools/list");
    const names = list.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(names, ["backfill", "diff", "doctor", "export_page", "list_pages", "migrate"]);
    const diffTool = list.result.tools.find((t: any) => t.name === "diff");
    assert.match(diffTool.description, /READ-ONLY/);
    const badDiff = await c.call("tools/call", { name: "diff", arguments: {} });
    assert.equal(badDiff.result.isError, true);
    assert.match(badDiff.result.content[0].text, /url.*pageId/);
    const migrate = list.result.tools.find((t: any) => t.name === "migrate");
    assert.equal(migrate.inputSchema.properties.dryRun.default, true);

    const doc = await c.call("tools/call", { name: "doctor", arguments: {} });
    assert.equal(doc.result.isError, true); // no tokens configured
    const parsed = JSON.parse(doc.result.content[0].text);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.checks.some((k: any) => k.name === "drime token" && !k.ok));

    const bad = await c.call("tools/call", { name: "migrate", arguments: {} });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /url.*pageId/);

    const unknown = await c.call("tools/call", { name: "nope", arguments: {} });
    assert.equal(unknown.error.code, -32602);
    const nometh = await c.call("bogus/method");
    assert.equal(nometh.error.code, -32601);
    assert.deepEqual((await c.call("ping")).result, {});
  } finally { c.close(); }
});

test("MCP: migrate defaults to dry-run (live, opt-in)", { skip: process.env.MCP_LIVE_MIGRATE_URL ? false : "MCP_LIVE_MIGRATE_URL not set" }, async () => {
  const c = client({ DRIME_API_TOKEN: process.env.DRIME_API_TOKEN, DRIME_WORKSPACE_ID: process.env.DRIME_WORKSPACE_ID });
  try {
    await c.call("initialize", { protocolVersion: "2025-06-18" });
    const r = await c.call("tools/call", { name: "migrate", arguments: { url: process.env.MCP_LIVE_MIGRATE_URL } });
    assert.equal(r.result.isError, false);
    const out = JSON.parse(r.result.content[0].text);
    assert.equal(out.dryRun, true);
    assert.ok(out.pages >= 1);
  } finally { c.close(); }
});
