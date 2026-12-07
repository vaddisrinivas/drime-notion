/**
 * `drime-notion notion-login` — get a Notion token via OAuth (public integration)
 * instead of pasting an internal-integration secret.
 *
 *   1. starts a callback server on http://localhost:<port>/callback
 *   2. opens Notion's authorize URL in your browser
 *   3. exchanges the code at POST /v1/oauth/token with
 *      NOTION_OAUTH_CLIENT_ID / NOTION_OAUTH_CLIENT_SECRET (from env / .env)
 *   4. writes NOTION_TOKEN=<access token> into .env (never prints it)
 *
 * Register http://localhost:<port>/callback as a redirect URI on your Notion
 * public integration. Status: verified end-to-end against a fake Notion OAuth
 * server (test/extension/notion-login.test.ts); needs a registered public
 * integration to use for real.
 */
import { createServer, type Server } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { arg, has } from "../context.ts";

export const DEFAULT_AUTHORIZE_URL = "https://api.notion.com/v1/oauth/authorize";
export const DEFAULT_TOKEN_URL = "https://api.notion.com/v1/oauth/token";

export type LoginOptions = {
  clientId: string;
  clientSecret: string;
  port?: number;              // 0 = any free port
  envFile?: string;           // default ".env"
  authorizeUrl?: string;
  tokenUrl?: string;
  timeoutMs?: number;         // default 5 min
  /** Open the authorize URL (default: the OS browser). */
  open?: (url: string) => void | Promise<void>;
  log?: (line: string) => void;
};

export type LoginResult = { workspaceName?: string; botId?: string; envFile: string; redirectUri: string };

export function openInBrowser(url: string): void {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  spawn(cmd, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

/** Set KEY=value in a dotenv file (replace the line if present, else append). */
export async function upsertEnv(file: string, key: string, value: string): Promise<void> {
  const text = existsSync(file) ? await readFile(file, "utf8") : "";
  const lines = text.split("\n");
  const re = new RegExp(`^\\s*${key}\\s*=`);
  const i = lines.findIndex((l) => re.test(l));
  if (i >= 0) lines[i] = `${key}=${value}`;
  else {
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(`${key}=${value}`, "");
  }
  await writeFile(file, lines.join("\n"), { mode: 0o600 });
}

export async function exchangeCode(o: { tokenUrl: string; clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<any> {
  const res = await fetch(o.tokenUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${o.clientId}:${o.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/json", Accept: "application/json",
    },
    body: JSON.stringify({ grant_type: "authorization_code", code: o.code, redirect_uri: o.redirectUri }),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Notion token exchange failed (${res.status}): ${j?.error_description ?? j?.error ?? j?.message ?? res.statusText}`);
  if (!j?.access_token) throw new Error("Notion token exchange returned no access_token.");
  return j;
}

const page = (title: string, msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:60px auto;max-width:520px"><h2>${title}</h2><p>${msg}</p></body>`;

export async function notionLogin(o: LoginOptions): Promise<LoginResult> {
  if (!o.clientId || !o.clientSecret) throw new Error("Set NOTION_OAUTH_CLIENT_ID and NOTION_OAUTH_CLIENT_SECRET (env or .env) — from your Notion public integration.");
  const log = o.log ?? ((l: string) => process.stderr.write(l + "\n"));
  const envFile = o.envFile ?? ".env";
  const state = randomBytes(16).toString("hex");
  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    const got = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      server = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://localhost");
        if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const err = u.searchParams.get("error");
        const fail = (msg: string) => { res.writeHead(400, { "Content-Type": "text/html" }).end(page("Notion login failed", msg)); reject(new Error(msg)); };
        if (err) return fail(`Notion returned error: ${err}`);
        if (u.searchParams.get("state") !== state) return fail("State mismatch — ignoring this callback.");
        const code = u.searchParams.get("code");
        if (!code) return fail("No authorization code in the callback.");
        res.writeHead(200, { "Content-Type": "text/html" }).end(page("Notion connected", "You can close this tab and return to the terminal."));
        resolve({ code, redirectUri });
      });
      let redirectUri = "";
      server.on("error", reject);
      server.listen(o.port ?? 8765, "127.0.0.1", () => {
        const addr = server!.address();
        const port = typeof addr === "object" && addr ? addr.port : o.port;
        redirectUri = `http://localhost:${port}/callback`;
        const auth = new URL(o.authorizeUrl ?? DEFAULT_AUTHORIZE_URL);
        auth.searchParams.set("client_id", o.clientId);
        auth.searchParams.set("response_type", "code");
        auth.searchParams.set("owner", "user");
        auth.searchParams.set("redirect_uri", redirectUri);
        auth.searchParams.set("state", state);
        log(`→ Opening Notion to authorize (redirect ${redirectUri}). If no browser opens, visit:\n  ${auth}`);
        Promise.resolve((o.open ?? openInBrowser)(auth.toString())).catch(reject);
      });
      timer = setTimeout(() => reject(new Error("Timed out waiting for the Notion OAuth callback.")), o.timeoutMs ?? 300_000);
    });
    const { code, redirectUri } = await got;
    const tok = await exchangeCode({ tokenUrl: o.tokenUrl ?? DEFAULT_TOKEN_URL, clientId: o.clientId, clientSecret: o.clientSecret, code, redirectUri });
    await upsertEnv(envFile, "NOTION_TOKEN", tok.access_token);
    log(`✓ Connected to Notion workspace "${tok.workspace_name ?? "?"}". NOTION_TOKEN saved to ${envFile}.`);
    return { workspaceName: tok.workspace_name, botId: tok.bot_id, envFile, redirectUri };
  } finally {
    if (timer) clearTimeout(timer);
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  }
}

export const command = {
  name: "notion-login",
  summary: "Get a Notion token via OAuth (public integration) and save it to .env",
  usage: "drime-notion notion-login [--port 8765] [--dotenv .env] [--no-open]",
  async run(): Promise<void> {
    const port = Number(arg(["--port"], "8765"));
    await notionLogin({
      clientId: process.env.NOTION_OAUTH_CLIENT_ID ?? "",
      clientSecret: process.env.NOTION_OAUTH_CLIENT_SECRET ?? "",
      port: Number.isFinite(port) ? port : 8765,
      envFile: arg(["--dotenv"], ".env"),
      authorizeUrl: process.env.NOTION_OAUTH_AUTHORIZE_URL,
      tokenUrl: process.env.NOTION_OAUTH_TOKEN_URL,
      open: has("--no-open") ? () => {} : openInBrowser,
    });
  },
};
