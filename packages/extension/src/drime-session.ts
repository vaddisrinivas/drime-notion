/// <reference types="chrome" />
/**
 * EXPERIMENTAL, OFF BY DEFAULT — Drime "session mode".
 *
 * Instead of a Bearer API token, try to reuse the user's logged-in
 * app.drime.cloud cookie session (Laravel Sanctum SPA auth):
 *   1. GET https://app.drime.cloud/sanctum/csrf-cookie  (credentials: include)
 *   2. read the XSRF-TOKEN cookie via chrome.cookies
 *   3. send it URL-decoded as X-XSRF-TOKEN, with credentials: include,
 *      X-Requested-With: XMLHttpRequest and NO Authorization header.
 *
 * This is a `fetch` passed into core's DrimeClient ({ auth: "session" }), not a
 * global monkeypatch: nothing else in the worker is affected.
 *
 * Verification status (see README "Session mode"): the request shape was
 * observed against the real Drime origin from a real Chromium extension service
 * worker WITHOUT a login (test/extension/session-mode.e2e.ts). A logged-in run
 * has NOT been verified, so this must stay opt-in and labelled experimental.
 */
import { DrimeClient } from "@drime-notion/core";

export const DRIME_ORIGIN = "https://app.drime.cloud";

let xsrf: string | undefined;

/** Fetch Sanctum's CSRF cookie and return the decoded XSRF token (if the browser stored one). */
export async function refreshXsrf(f: typeof fetch = fetch): Promise<string | undefined> {
  await f(`${DRIME_ORIGIN}/sanctum/csrf-cookie`, { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" } });
  const c = await chrome.cookies.get({ url: DRIME_ORIGIN, name: "XSRF-TOKEN" });
  xsrf = c?.value ? decodeURIComponent(c.value) : undefined;
  return xsrf;
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/** Build the session-mode request init (pure: exported for unit tests). */
export function sessionInit(init: RequestInit | undefined, token: string | undefined): RequestInit {
  const headers = new Headers(init?.headers);
  headers.delete("Authorization");
  headers.set("X-Requested-With", "XMLHttpRequest");
  if (token) headers.set("X-XSRF-TOKEN", token);
  return { ...init, headers, credentials: "include" };
}

/** fetch for DrimeClient in session mode. Non-Drime URLs pass straight through. */
export async function sessionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!urlOf(input).startsWith(DRIME_ORIGIN + "/")) return fetch(input, init);
  const send = async () => fetch(input, sessionInit(init, xsrf ?? (await refreshXsrf())));
  let res = await send();
  // 419 = CSRF token mismatch/expired: refresh once and retry.
  if (res.status === 419) { xsrf = undefined; res = await send(); }
  return res;
}

export function sessionDrimeClient(workspaceId: number): DrimeClient {
  return new DrimeClient({ auth: "session", fetch: sessionFetch, token: "", workspaceId });
}

/** True if the browser holds an app.drime.cloud XSRF cookie after asking Sanctum for one.
 *  NOTE: Sanctum hands out an XSRF cookie to anyone, logged in or not, so this
 *  only proves cookies flow, not that a session exists. */
export async function hasDrimeSession(): Promise<boolean> {
  try { return !!(await refreshXsrf()); } catch { return false; }
}
