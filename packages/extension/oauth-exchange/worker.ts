/**
 * Notion OAuth token-exchange endpoint for the drime-notion extension.
 *
 * Why: a Notion public integration's token exchange needs the CLIENT SECRET,
 * which must never ship inside a browser extension. Deploy this tiny function
 * (Cloudflare Worker shown; it is plain fetch-handler code, so it also runs on
 * Deno Deploy / Vercel Edge with trivial changes) and paste its URL into the
 * extension's Settings → "Token-exchange URL".
 *
 *   POST /exchange   {"code": "...", "redirect_uri": "https://<ext-id>.chromiumapp.org/notion"}
 *   -> Notion's token response ({access_token, workspace_name, bot_id, ...})
 *
 * Environment (wrangler secrets / vars):
 *   NOTION_OAUTH_CLIENT_ID      public integration client id
 *   NOTION_OAUTH_CLIENT_SECRET  client secret  (wrangler secret put NOTION_OAUTH_CLIENT_SECRET)
 *   ALLOWED_ORIGINS             comma list of extension origins allowed to call this,
 *                               e.g. "chrome-extension://abcd…,moz-extension://…" ("*" = any; not recommended)
 *   ALLOWED_REDIRECTS           optional comma list of exact redirect URIs; default: any
 *                               https://<id>.chromiumapp.org/… or https://<id>.extensions.allizom.org/…
 *   NOTION_TOKEN_URL            optional override (tests point it at a fake server)
 *
 * The worker stores nothing and logs nothing; the access token is returned to
 * the caller only.
 */

export type Env = {
  NOTION_OAUTH_CLIENT_ID: string;
  NOTION_OAUTH_CLIENT_SECRET: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_REDIRECTS?: string;
  NOTION_TOKEN_URL?: string;
};

const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

function cors(origin: string | null, env: Env): Record<string, string> {
  const allowed = list(env.ALLOWED_ORIGINS);
  const ok = origin && (allowed.includes("*") || allowed.includes(origin));
  return ok
    ? { "Access-Control-Allow-Origin": origin!, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" }
    : {};
}

function redirectAllowed(uri: string, env: Env): boolean {
  const exact = list(env.ALLOWED_REDIRECTS);
  if (exact.length) return exact.includes(uri);
  try {
    const u = new URL(uri);
    return u.protocol === "https:" && (/^[a-p]{32}\.chromiumapp\.org$/.test(u.hostname) || /\.extensions\.allizom\.org$/.test(u.hostname));
  } catch { return false; }
}

const json = (body: unknown, status: number, extra: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const origin = req.headers.get("Origin");
    const h = cors(origin, env);
    if (req.method === "OPTIONS") return new Response(null, { status: h["Access-Control-Allow-Origin"] ? 204 : 403, headers: h });
    if (req.method !== "POST" || new URL(req.url).pathname !== "/exchange") return json({ error: "not_found" }, 404, h);
    // Browsers always send Origin on cross-origin POSTs; refuse unknown callers.
    if (origin && !h["Access-Control-Allow-Origin"]) return json({ error: "origin_not_allowed" }, 403, {});
    if (!env.NOTION_OAUTH_CLIENT_ID || !env.NOTION_OAUTH_CLIENT_SECRET) return json({ error: "server_not_configured" }, 500, h);

    let body: any;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400, h); }
    const code = typeof body?.code === "string" ? body.code : "";
    const redirectUri = typeof body?.redirect_uri === "string" ? body.redirect_uri : "";
    if (!code || !redirectUri) return json({ error: "missing code or redirect_uri" }, 400, h);
    if (!redirectAllowed(redirectUri, env)) return json({ error: "redirect_uri_not_allowed" }, 400, h);

    const basic = btoa(`${env.NOTION_OAUTH_CLIENT_ID}:${env.NOTION_OAUTH_CLIENT_SECRET}`);
    const res = await fetch(env.NOTION_TOKEN_URL || "https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    });
    const out = await res.json().catch(() => ({ error: "bad_upstream_response" }));
    return json(out, res.status, h);
  },
};
