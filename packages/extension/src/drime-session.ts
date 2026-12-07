/// <reference types="chrome" />
/**
 * EXPERIMENTAL — Drime "session mode".
 *
 * Instead of a Bearer API token, reuse the user's logged-in app.drime.cloud
 * cookie session (Laravel Sanctum SPA auth):
 *   1. GET https://app.drime.cloud/sanctum/csrf-cookie  (credentials: include)
 *   2. read the XSRF-TOKEN cookie via chrome.cookies
 *   3. send it URL-decoded as X-XSRF-TOKEN, with credentials: include,
 *      and WITHOUT an Authorization header.
 *
 * DrimeClient (core) only speaks Bearer, so this is done by wrapping
 * globalThis.fetch — ONLY in the service worker, ONLY for app.drime.cloud
 * requests, and ONLY while session mode is enabled. Everything else passes
 * through untouched. Isolated here so it can be removed without side effects.
 */

const DRIME_ORIGIN = "https://app.drime.cloud";
/** Placeholder token: DrimeClient requires a non-empty token; the wrapper strips it. */
export const SESSION_TOKEN_PLACEHOLDER = "session-mode";

let enabled = false;
let installed = false;
let xsrf: string | undefined;
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);

async function refreshXsrf(): Promise<string | undefined> {
  await realFetch(`${DRIME_ORIGIN}/sanctum/csrf-cookie`, { credentials: "include" });
  const c = await chrome.cookies.get({ url: DRIME_ORIGIN, name: "XSRF-TOKEN" });
  xsrf = c?.value ? decodeURIComponent(c.value) : undefined;
  return xsrf;
}

function isDrime(input: RequestInfo | URL): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return url.startsWith(DRIME_ORIGIN + "/");
}

async function sessionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!enabled || !isDrime(input)) return realFetch(input, init);
  const send = async () => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete("Authorization");
    headers.set("X-Requested-With", "XMLHttpRequest");
    const token = xsrf ?? (await refreshXsrf());
    if (token) headers.set("X-XSRF-TOKEN", token);
    return realFetch(input, { ...init, headers, credentials: "include" });
  };
  let res = await send();
  // 419 = CSRF token mismatch/expired: refresh once and retry.
  if (res.status === 419) { xsrf = undefined; res = await send(); }
  return res;
}

/** Turn session mode on/off for subsequent requests. Installs the wrapper lazily. */
export function setDrimeSessionMode(on: boolean): void {
  enabled = on;
  if (!on) xsrf = undefined;
  if (on && !installed) { globalThis.fetch = sessionFetch as typeof fetch; installed = true; }
}

export function isDrimeSessionMode(): boolean { return enabled; }

/** True if the browser currently has an app.drime.cloud session cookie we can use. */
export async function hasDrimeSession(): Promise<boolean> {
  try { return !!(await refreshXsrf()); } catch { return false; }
}
