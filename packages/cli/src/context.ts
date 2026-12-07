/**
 * Shared CLI context: argv helpers, output (human / --json), clients, env.
 * Every command (built-in or a plugin in ./commands/) uses these.
 */
import { readFileSync, existsSync, appendFileSync, mkdirSync } from "node:fs";
import { DrimeClient, NotionClient } from "../../core/src/index.ts";

export function loadEnv(file = ".env") {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

export function arg(flags: string[], def?: string): string | undefined {
  const argv = process.argv;
  for (const f of flags) {
    const i = argv.indexOf(f);
    if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(f + "="));
    if (eq) return eq.slice(f.length + 1);
  }
  return def;
}
export function has(flag: string): boolean { return process.argv.includes(flag); }

export const JSON_OUT = has("--json");
export const DRY = has("--dry-run") || has("-n");

/** Print a result: JSON with --json, else the human text. */
export function emit(obj: unknown, human: string) {
  process.stdout.write(JSON_OUT ? JSON.stringify(obj, null, 2) + "\n" : human);
}
/** Progress to stderr (silent with --json so stdout stays machine-readable). */
export function info(line: string) { if (!JSON_OUT) process.stderr.write(line + "\n"); }

export function drimeClient(): DrimeClient {
  const wsArg = arg(["--workspace", "--workspaceId"]);
  const wsId = wsArg !== undefined ? Number(wsArg) : (process.env.DRIME_WORKSPACE_ID ? Number(process.env.DRIME_WORKSPACE_ID) : 0);
  return new DrimeClient({ token: process.env.DRIME_API_TOKEN ?? "", base: process.env.DRIME_BASE, workspaceId: wsId });
}
export function notionClient(): NotionClient {
  return new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION });
}

/** Local-only run history (.drime-notion/runs.jsonl) — never sent anywhere. */
export function recordRun(entry: Record<string, unknown>) {
  if (has("--no-history")) return;
  try {
    mkdirSync(".drime-notion", { recursive: true });
    appendFileSync(".drime-notion/runs.jsonl", JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* history is best-effort */ }
}

/** Live progress line with ETA on a TTY; plain lines otherwise. */
export function progressBar() {
  const tty = !!process.stderr.isTTY && !JSON_OUT;
  const start = Date.now();
  let last = "";
  return {
    update(done: number, total: number, label = "") {
      if (!tty) return;
      const pct = total ? Math.min(1, done / total) : 0;
      const el = (Date.now() - start) / 1000;
      const eta = done > 0 && total > done ? Math.round((el / done) * (total - done)) : 0;
      const w = 24, fill = Math.round(pct * w);
      const line = `[${"█".repeat(fill)}${"░".repeat(w - fill)}] ${done}/${total}${eta ? `  ETA ${eta}s` : ""}  ${label}`.slice(0, (process.stderr.columns ?? 100) - 1);
      if (line !== last) { process.stderr.write(`\r\x1b[K${line}`); last = line; }
    },
    clear() { if (tty && last) process.stderr.write("\r\x1b[K"); last = ""; },
  };
}

/** A CLI plugin command (files in ./commands/ export `command`). */
export type Command = {
  name: string;
  summary: string;
  usage?: string;
  run(): Promise<void>;
};
