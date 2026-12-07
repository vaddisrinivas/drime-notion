/**
 * Notion OAuth (public integration) for the extension — pure logic, no chrome.*,
 * so it is unit-testable from Node. The worker wires it to
 * chrome.identity.launchWebAuthFlow.
 *
 * The client SECRET never ships in the extension. The authorization code is
 * sent to a small token-exchange endpoint you deploy (see
 * packages/extension/oauth-exchange/), which holds the secret and calls
 * POST https://api.notion.com/v1/oauth/token on our behalf.
 *
 * Status: implemented and verified against a fake OAuth server only; using it
 * for real needs a registered Notion public integration + a deployed exchange.
 */

export const NOTION_AUTHORIZE_URL = "https://api.notion.com/v1/oauth/authorize";

export type OAuthConfig = {
  clientId: string;
  exchangeUrl: string;
  /** Override for tests (fake OAuth server). */
  authorizeUrl?: string;
};

export type NotionOAuthToken = {
  accessToken: string;
  workspaceName?: string;
  workspaceId?: string;
  botId?: string;
};

export function randomState(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function buildAuthorizeUrl(cfg: { clientId: string; redirectUri: string; state: string; authorizeUrl?: string }): string {
  if (!cfg.clientId) throw new Error("Notion OAuth client id is not set.");
  const u = new URL(cfg.authorizeUrl || NOTION_AUTHORIZE_URL);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("owner", "user");
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("state", cfg.state);
  return u.toString();
}

/** Validate the redirect Notion sent back and return the authorization code. */
export function parseCallback(redirectedTo: string, expectedState: string): string {
  const u = new URL(redirectedTo);
  const err = u.searchParams.get("error");
  if (err) throw new Error(`Notion authorization failed: ${err}`);
  if (u.searchParams.get("state") !== expectedState) throw new Error("OAuth state mismatch (possible CSRF) — try again.");
  const code = u.searchParams.get("code");
  if (!code) throw new Error("Notion redirect carried no authorization code.");
  return code;
}

export function validateExchangeUrl(s: string): URL {
  let u: URL;
  try { u = new URL(s); } catch { throw new Error("Token-exchange URL is not a valid URL."); }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error("Token-exchange URL must be https:// (http:// only for localhost).");
  return u;
}

/** POST {code, redirect_uri} to the exchange endpoint; it returns Notion's token response. */
export async function exchangeCode(
  exchangeUrl: string, code: string, redirectUri: string, f: typeof fetch = fetch,
): Promise<NotionOAuthToken> {
  const u = validateExchangeUrl(exchangeUrl);
  const res = await f(u.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ code, redirect_uri: redirectUri }),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${j?.error_description ?? j?.error ?? j?.message ?? res.statusText}`);
  if (typeof j?.access_token !== "string" || !j.access_token) throw new Error("Token exchange returned no access_token.");
  return { accessToken: j.access_token, workspaceName: j.workspace_name, workspaceId: j.workspace_id, botId: j.bot_id };
}

/** Full flow with injected I/O: launch = chrome.identity.launchWebAuthFlow in the worker. */
export async function runNotionOAuth(
  cfg: OAuthConfig,
  io: { redirectUri: string; launch: (url: string) => Promise<string | undefined>; fetch?: typeof fetch; state?: string },
): Promise<NotionOAuthToken> {
  validateExchangeUrl(cfg.exchangeUrl);
  const state = io.state ?? randomState();
  const url = buildAuthorizeUrl({ clientId: cfg.clientId, redirectUri: io.redirectUri, state, authorizeUrl: cfg.authorizeUrl });
  const back = await io.launch(url);
  if (!back) throw new Error("Notion sign-in was cancelled.");
  const code = parseCallback(back, state);
  return exchangeCode(cfg.exchangeUrl, code, io.redirectUri, io.fetch ?? fetch);
}
