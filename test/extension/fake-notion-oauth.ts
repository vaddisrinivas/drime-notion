/**
 * Fake Notion OAuth server for offline tests:
 *   GET  /v1/oauth/authorize?client_id&redirect_uri&state&response_type=code&owner=user
 *        -> 302 redirect_uri?code=<code>&state=<state>   (simulates the user clicking "Allow")
 *   POST /v1/oauth/token  Basic client_id:secret, {grant_type, code, redirect_uri}
 *        -> {access_token, workspace_name, ...} — enforces Notion's rules
 *           (right credentials, single-use code, same redirect_uri).
 */
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";

export type FakeOAuth = {
  base: string;
  authorizeUrl: string;
  tokenUrl: string;
  issued: { code: string; redirectUri: string; used: boolean }[];
  tokenCalls: any[];
  accessToken: string;
  close(): Promise<void>;
};

export async function startFakeNotionOAuth(cfg: { clientId: string; clientSecret: string; deny?: boolean }): Promise<FakeOAuth> {
  const issued: FakeOAuth["issued"] = [];
  const tokenCalls: any[] = [];
  const accessToken = `fake-ntn-${randomBytes(6).toString("hex")}`;
  const server: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const send = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && u.pathname === "/v1/oauth/authorize") {
      const p = u.searchParams;
      if (p.get("client_id") !== cfg.clientId || p.get("response_type") !== "code" || p.get("owner") !== "user" || !p.get("redirect_uri")) return send(400, { error: "invalid_request" });
      const to = new URL(p.get("redirect_uri")!);
      if (cfg.deny) to.searchParams.set("error", "access_denied");
      else {
        const code = `code-${randomBytes(6).toString("hex")}`;
        issued.push({ code, redirectUri: p.get("redirect_uri")!, used: false });
        to.searchParams.set("code", code);
      }
      if (p.get("state")) to.searchParams.set("state", p.get("state")!);
      res.writeHead(302, { Location: to.toString() }); res.end(); return;
    }
    if (req.method === "POST" && u.pathname === "/v1/oauth/token") {
      let raw = ""; for await (const c of req) raw += c;
      const body = JSON.parse(raw || "{}");
      tokenCalls.push({ auth: req.headers.authorization, body });
      const expected = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`;
      if (req.headers.authorization !== expected) return send(401, { error: "invalid_client" });
      const grant = issued.find((g) => g.code === body.code);
      if (body.grant_type !== "authorization_code" || !grant || grant.used) return send(400, { error: "invalid_grant" });
      if (grant.redirectUri !== body.redirect_uri) return send(400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
      grant.used = true;
      return send(200, { access_token: accessToken, token_type: "bearer", bot_id: "bot-1", workspace_name: "Fake Workspace", workspace_id: "ws-1", owner: { type: "user" } });
    }
    send(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base, authorizeUrl: `${base}/v1/oauth/authorize`, tokenUrl: `${base}/v1/oauth/token`, issued, tokenCalls, accessToken,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Act like the browser: GET the authorize URL and return the Location it redirects to. */
export async function followAuthorize(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  const loc = res.headers.get("location");
  if (res.status !== 302 || !loc) throw new Error(`authorize did not redirect (${res.status})`);
  return loc;
}
