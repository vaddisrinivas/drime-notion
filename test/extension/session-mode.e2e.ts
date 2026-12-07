/**
 * EXPERIMENTAL session mode, exercised for real against https://app.drime.cloud
 * from the extension's service worker in Chromium — WITHOUT a Drime login (we
 * must not enter passwords, and no cookie can be imported without credentials).
 *
 * What this proves / records (see README "Session mode"):
 *  1. the real code path (Settings -> session mode -> Test connection) runs and
 *     fails cleanly with Drime's actual answer;
 *  2. the request shape the session client sends (no Authorization header,
 *     X-XSRF-TOKEN = decoded XSRF-TOKEN cookie, X-Requested-With, cookies sent);
 *  3. how Sanctum classifies a chrome-extension:// caller: a POST with a BOGUS
 *     X-XSRF-TOKEN gets 419 if Sanctum treats the request as stateful (so a
 *     logged-in cookie session could work), or 401 if it ignores cookies for
 *     this origin (so session mode cannot work from an extension).
 * Network: hits app.drime.cloud anonymously; needs no credentials.
 */
import { test, expect } from "@playwright/test";
import { launchExtension, type Ext } from "./fixtures.ts";

let ext: Ext;
test.describe.configure({ mode: "serial" });
test.beforeAll(async () => { ext = await launchExtension(); });
test.afterAll(async () => { await ext?.close(); });

test("session mode (no login): real Drime responses + request shape", async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.url("options.html"));
  await page.check("#drimeSessionMode");
  await page.click("#test");
  const drimeLine = page.locator("#result-drime");
  await expect(drimeLine).toHaveText(/^[✓✗] Drime:/, { timeout: 60_000 });
  const uiResult = (await drimeLine.textContent())!;
  test.info().annotations.push({ type: "ui: Test connection (session mode)", description: uiResult });
  // Without a login this must NOT report success.
  expect(uiResult).toMatch(/^✗ Drime:/);

  // Probe in the worker exactly as drime-session.ts does (cookie VALUES never leave the worker).
  const probe = await ext.sw.evaluate(async () => {
    const O = "https://app.drime.cloud";
    const out: Record<string, unknown> = {};
    const csrf = await fetch(`${O}/sanctum/csrf-cookie`, { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" } });
    out.csrfStatus = csrf.status;
    // chrome.cookies.get({url,name}) is what drime-session.ts uses.
    const x = await chrome.cookies.get({ url: O, name: "XSRF-TOKEN" });
    out.xsrfCookie = x ? `${x.name} domain=${x.domain} sameSite=${x.sameSite} secure=${x.secure}` : null;
    out.getAllNames = (await chrome.cookies.getAll({ url: O })).map((c) => c.name);
    const token = x ? decodeURIComponent(x.value) : "";
    const call = async (method: string, xsrf: string, body?: unknown, path = "/api/v1/v1/notes") => {
      const r = await fetch(`${O}${path}`, {
        method, credentials: "include",
        headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest", ...(xsrf ? { "X-XSRF-TOKEN": xsrf } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const t = await r.text();
      let msg = t.slice(0, 120);
      try { msg = JSON.parse(t).message ?? msg; } catch { /* html */ }
      return { status: r.status, msg };
    };
    out.meWithXsrf = await call("GET", token, undefined, "/api/v1/users/me");
    out.listNotesAnon = await call("GET", token);
    out.postWithXsrf = await call("POST", token, { title: "probe", workspaceId: 0 });
    out.postBogusXsrf = await call("POST", "bogus-token", { title: "probe", workspaceId: 0 });
    return out;
  });
  test.info().annotations.push({ type: "probe", description: JSON.stringify(probe) });
  console.log("SESSION-MODE PROBE", JSON.stringify(probe));
  console.log("SESSION-MODE UI", uiResult);
  const st = (k: string) => (probe[k] as any).status as number;
  expect(probe.csrfStatus).toBe(204);
  expect(probe.xsrfCookie, "the worker can read Sanctum's XSRF-TOKEN cookie").toBeTruthy();
  expect(st("meWithXsrf"), "anonymous /users/me is rejected").toBe(401);
  // Why Test connection uses /users/me: /v1/notes answers 200 {notes:[]} to anyone.
  expect(st("listNotesAnon")).toBe(200);
  // KEY FINDING: from app.drime.cloud a bogus X-XSRF-TOKEN gets 419 (Sanctum's
  // stateful/CSRF path). From the extension it does NOT — Sanctum treats a
  // chrome-extension:// caller as non-stateful and ignores the cookie session.
  // If this ever becomes 419, re-evaluate session mode.
  expect(st("postBogusXsrf"), "Sanctum does not apply its stateful (cookie) guard to extension requests").not.toBe(419);
  expect(st("postWithXsrf")).toBe(st("postBogusXsrf"));
  await page.close();
});

test("session client request shape (captured at the network layer)", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  // Route the worker's Drime traffic through Playwright so we can inspect it, then let it continue.
  await ext.context.route("https://app.drime.cloud/api/**", async (route) => {
    seen.push({ url: route.request().url(), headers: await route.request().allHeaders() });
    await route.continue();
  });
  const page = await ext.context.newPage();
  await page.goto(ext.url("options.html"));
  await expect(page.locator("#drimeSessionMode")).toBeChecked(); // persisted from the previous test
  await page.click("#test");
  await expect(page.locator("#result-drime")).toHaveText(/^✗ Drime:/, { timeout: 60_000 });
  await ext.context.unroute("https://app.drime.cloud/api/**");
  const names = seen.map((s) => ({ url: s.url, headers: Object.keys(s.headers).sort() }));
  console.log("SESSION-MODE CAPTURED", JSON.stringify(names));
  test.info().annotations.push({ type: "captured", description: JSON.stringify(names) });
  test.skip(seen.length === 0, "Playwright did not surface service-worker requests on this Chromium build");
  // The auth probe (/users/me) is the first Drime API call the session client makes.
  const me = seen.find((s) => s.url.endsWith("/api/v1/users/me"))!;
  expect(me, "session-mode request reached the network").toBeTruthy();
  expect(me.headers["authorization"], "no Bearer header in session mode").toBeUndefined();
  expect(me.headers["x-xsrf-token"], "decoded XSRF cookie sent as X-XSRF-TOKEN").toBeTruthy();
  expect(me.headers["x-requested-with"]).toBe("XMLHttpRequest");
  expect(me.headers["cookie"], "browser attached Drime cookies (credentials: include)").toMatch(/XSRF-TOKEN=.*drime_sess_/s);
  await page.close();
});
