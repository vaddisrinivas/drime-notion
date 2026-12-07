#!/usr/bin/env node
/**
 * @drime-notion/mcp - Model Context Protocol server (stdio) for drime-notion.
 *
 * Dependency-free JSON-RPC 2.0 over newline-delimited stdio. Each tool shells
 * out to the `drime-notion` CLI with `--json`, so the MCP surface can never
 * drift from the CLI and inherits all of its safety behaviour (dry-run, ID map).
 * Credentials come from the server's environment (DRIME_API_TOKEN,
 * DRIME_WORKSPACE_ID, NOTION_TOKEN); they are never accepted as tool arguments
 * and never echoed back.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const SERVER_INFO = { name: "drime-notion", version: "0.1.0" };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// ---------------------------------------------------------------- CLI runner

function findCli(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (process.env.DRIME_NOTION_CLI) candidates.push(process.env.DRIME_NOTION_CLI);
  try { candidates.push(createRequire(import.meta.url).resolve("drime-notion/dist/cli.js")); } catch { /* not installed as a dependency */ }
  candidates.push(path.join(here, "../../cli/dist/cli.js"), path.join(here, "../../cli/src/cli.ts"));
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error("drime-notion CLI not found. Install it (npm i -g drime-notion) or set DRIME_NOTION_CLI.");
  return found;
}

type RunResult = { code: number; stdout: string; stderr: string };

function runCli(args: string[], cwd?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [findCli(), ...args, "--no-history"], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

// --------------------------------------------------------------------- tools

type Args = Record<string, unknown>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(a: Args): Promise<{ text: string; isError?: boolean }>;
};

const str = (a: Args, k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
const bool = (a: Args, k: string, def: boolean) => (typeof a[k] === "boolean" ? (a[k] as boolean) : def);
const num = (a: Args, k: string) => (typeof a[k] === "number" ? String(a[k]) : undefined);

function common(a: Args): string[] {
  const out: string[] = [];
  const ws = typeof a.workspace === "number" ? String(a.workspace) : str(a, "workspace");
  if (ws !== undefined) out.push("--workspace", ws);
  return out;
}

function result(r: RunResult): { text: string; isError?: boolean } {
  const out = r.stdout.trim();
  // --json prints {"error": "..."} on failure; keep stderr only when stdout is empty.
  const text = out || r.stderr.trim() || `(no output, exit ${r.code})`;
  return { text, isError: r.code !== 0 };
}

const workspaceProp = { workspace: { type: ["integer", "string"], description: "Drime workspace id (0 = personal). Defaults to DRIME_WORKSPACE_ID." } };

const tools: Tool[] = [
  {
    name: "doctor",
    description: "Check Node version, .env, Drime token and Notion token connectivity. Never prints secrets.",
    inputSchema: { type: "object", properties: { ...workspaceProp }, additionalProperties: false },
    run: async (a) => result(await runCli(["doctor", "--json", ...common(a)])),
  },
  {
    name: "list_pages",
    description: "List pages visible to the Notion integration (source=notion) or in the Drime workspace (source=drime): id and title.",
    inputSchema: { type: "object", properties: { source: { type: "string", enum: ["notion", "drime"], default: "drime" }, ...workspaceProp }, additionalProperties: false },
    run: async (a) => result(await runCli(["list", "--from", str(a, "source") ?? "drime", "--json", ...common(a)])),
  },
  {
    name: "migrate",
    description:
      "Migrate a Notion page tree (sub-pages, databases, row bodies) into Drime. DRY-RUN BY DEFAULT: reads Notion and reports what would be created without writing. " +
      "Set dryRun=false only after reviewing the dry run. Re-runs resume from the ID map; incremental=true re-syncs only changed pages.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Published Notion page URL (public, no Notion token needed)." },
        pageId: { type: "string", description: "Notion page id (private workspace; needs NOTION_TOKEN and the page shared with the integration)." },
        depth: { type: "integer", minimum: 0, description: "Max sub-page depth." },
        incremental: { type: "boolean", default: false },
        dryRun: { type: "boolean", default: true, description: "Default true: write nothing." },
        ...workspaceProp,
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const url = str(a, "url"), pageId = str(a, "pageId");
      if (!url && !pageId) return { text: "migrate: provide `url` (published Notion page) or `pageId`.", isError: true };
      const args = ["migrate", "--json"];
      if (url) args.push("--url", url);
      else args.push("--from", "notion", "--page", pageId!);
      const depth = num(a, "depth"); if (depth) args.push("--depth", depth);
      if (bool(a, "incremental", false)) args.push("--incremental");
      if (bool(a, "dryRun", true)) args.push("--dry-run");
      args.push(...common(a));
      return result(await runCli(args));
    },
  },
  {
    name: "diff",
    description:
      "READ-ONLY. Compare a migrated Notion page tree with its Drime copy since the last sync: pages new in Notion, changed in Notion, " +
      "changed in Drime, conflicting (changed on both sides) and deleted, with block counts/deltas. Needs a prior migrate/sync (ID map in the CLI's working directory).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Published Notion page URL (public source)." },
        pageId: { type: "string", description: "Notion page id (official API; needs NOTION_TOKEN)." },
        twoWay: { type: "boolean", default: false, description: "Classify Drime-only edits as pullable (as `sync --two-way` would)." },
        ...workspaceProp,
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const url = str(a, "url"), pageId = str(a, "pageId");
      if (!url && !pageId) return { text: "diff: provide `url` (published Notion page) or `pageId`.", isError: true };
      const args = ["diff", "--json"];
      if (url) args.push("--url", url); else args.push("--from", "notion", "--page", pageId!);
      if (bool(a, "twoWay", false)) args.push("--two-way");
      args.push(...common(a));
      return result(await runCli(args));
    },
  },
  {
    name: "backfill",
    description: "Add missing row page bodies to an EXISTING Drime database, matching rows by title. DRY-RUN BY DEFAULT; set dryRun=false to write.",
    inputSchema: {
      type: "object",
      properties: {
        drimeDb: { type: "string", description: "Drime database id or /dpages/db URL." },
        url: { type: "string", description: "Published Notion database URL (public source)." },
        notionDatabaseId: { type: "string", description: "Notion database id (official API; needs NOTION_TOKEN)." },
        force: { type: "boolean", default: false, description: "Overwrite rows that already have a body." },
        dryRun: { type: "boolean", default: true },
        ...workspaceProp,
      },
      required: ["drimeDb"],
      additionalProperties: false,
    },
    run: async (a) => {
      const db = str(a, "drimeDb"), url = str(a, "url"), nid = str(a, "notionDatabaseId");
      if (!db || (!url && !nid)) return { text: "backfill: provide `drimeDb` and either `url` or `notionDatabaseId`.", isError: true };
      const args = ["backfill", "--json", "--db", db];
      if (nid) args.push("--from", "notion", "--database", nid); else args.push("--url", url!);
      if (bool(a, "force", false)) args.push("--force");
      if (bool(a, "dryRun", true)) args.push("--dry-run");
      args.push(...common(a));
      return result(await runCli(args));
    },
  },
  {
    name: "export_page",
    description: "Export a Notion page (published URL) or a Drime page (UUID) to the portable .drime.json envelope and return its JSON. Optionally also save it to `out`.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Published Notion page URL." },
        drimePageId: { type: "string", description: "Drime page UUID." },
        out: { type: "string", description: "Optional file path to also write the .drime.json to." },
        ...workspaceProp,
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const url = str(a, "url"), pid = str(a, "drimePageId");
      if (!url && !pid) return { text: "export_page: provide `url` or `drimePageId`.", isError: true };
      const dir = await mkdtemp(path.join(tmpdir(), "drime-notion-mcp-"));
      try {
        const file = str(a, "out") ? path.resolve(str(a, "out")!) : path.join(dir, "page.drime.json");
        const args = ["export", "--out", file, ...(url ? ["--url", url] : ["--page", pid!, "--from", "drime"]), ...common(a)];
        const r = await runCli(args);
        if (r.code !== 0) return result(r);
        return { text: await readFile(file, "utf8") };
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  },
];

// ------------------------------------------------------------------ protocol

type Req = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

function send(msg: unknown) { process.stdout.write(JSON.stringify(msg) + "\n"); }
const reply = (id: Req["id"], resultObj: unknown) => send({ jsonrpc: "2.0", id, result: resultObj });
const fail = (id: Req["id"], code: number, message: string) => send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handle(req: Req) {
  const { id, method, params } = req;
  const isNotification = id === undefined;
  try {
    switch (method) {
      case "initialize": {
        const want = params?.protocolVersion;
        return reply(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(want) ? want : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: "Tools wrap the drime-notion CLI. migrate and backfill are dry-run by default; review the plan before passing dryRun=false.",
        });
      }
      case "ping": return reply(id, {});
      case "tools/list":
        return reply(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = tools.find((t) => t.name === params?.name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
        try {
          const r = await tool.run(params?.arguments ?? {});
          return reply(id, { content: [{ type: "text", text: r.text }], isError: !!r.isError });
        } catch (e: any) {
          return reply(id, { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true });
        }
      }
      default:
        if (isNotification) return; // notifications/initialized, notifications/cancelled, ...
        return fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (e: any) {
    if (!isNotification) fail(id, -32603, String(e?.message ?? e));
  }
}

const rl = createInterface({ input: process.stdin });
const pending = new Set<Promise<void>>();
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req: Req;
  try { req = JSON.parse(line); } catch { return fail(null, -32700, "Parse error"); }
  const p = handle(req).finally(() => pending.delete(p));
  pending.add(p);
});
rl.on("close", async () => { await Promise.all(pending); process.exit(0); });
