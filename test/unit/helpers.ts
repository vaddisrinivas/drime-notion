// Shared test helpers (not a test file: excluded by the *.test.ts glob).
import { readFileSync } from "node:fs";

/** Read a JSON file relative to the repo root. */
export function loadJson<T = any>(repoRelPath: string): T {
  return JSON.parse(readFileSync(new URL(`../../${repoRelPath}`, import.meta.url), "utf8")) as T;
}

/** Deep-normalize a value for structural comparison: drop undefined / false
 *  values, empty arrays, and BlockNote `id`s. IR mappers differ only in whether
 *  they emit `bold: false` vs omit it, so this compares meaning, not spelling. */
export function norm(v: any): any {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") {
    const out: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "id") continue;
      if (x === undefined || x === false || x === null) continue;
      if (Array.isArray(x) && x.length === 0) continue;
      out[k] = norm(x);
    }
    return out;
  }
  return v;
}

export type Recorded = { method: string; url: string; body: any };

/** Replace globalThis.fetch with a router; returns the request log and a restore fn. */
export function mockFetch(route: (method: string, url: URL, body: any) => unknown) {
  const calls: Recorded[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, url, body });
    const json = route(method, new URL(url), body);
    return new Response(JSON.stringify(json ?? {}), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
