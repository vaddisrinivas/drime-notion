#!/usr/bin/env node
/**
 * HTTP binding for the Notion-API-compatible facade (see facade.ts).
 *
 * Point any Notion client / SDK / integration / agent at this base URL with any
 * token, and its calls are translated to Drime via the adapter core:
 *
 *   const notion = new Client({ auth: 'any', baseUrl: 'http://localhost:3400' })
 *
 * Run:  node src/server.ts      (reads .env for DRIME_API_TOKEN)
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { handle } from "./facade.ts";

async function loadEnv() {
  if (!existsSync(".env")) return;
  const txt = await readFile(".env", "utf8");
  for (const line of txt.split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

async function readBody(req: any): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString("utf8");
  if (!s) return {};
  try { return JSON.parse(s); } catch { return {}; }
}

async function main() {
  await loadEnv();
  const port = Number(process.env.PORT ?? 3400);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const hasBody = req.method === "POST" || req.method === "PATCH" || req.method === "PUT";
      const body = hasBody ? await readBody(req) : {};
      const { status, json } = await handle(req.method ?? "GET", url.pathname, body);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    } catch (e: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "error", status: 500, code: "internal_error", message: e?.message ?? String(e) }));
    }
  });
  server.listen(port, () => {
    process.stdout.write(`Notion->Drime facade on http://localhost:${port}/v1\n`);
    process.stdout.write(`Point a Notion client there: new Client({ auth: 'any', baseUrl: 'http://localhost:${port}' })\n`);
  });
}

main();
