/** URL / id detection shared by the popup, job page and background worker.
 *  Pure string logic — no chrome.* — so it is unit-testable from Node. */

export type ParsedSource =
  | { kind: "notion"; id: string; origin: string; published: boolean; url?: string }
  | { kind: "drime"; id: string; url?: string };

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const HEX32 = /([0-9a-f]{32})(?![0-9a-f])/i;

/** 32-hex -> dashed 8-4-4-4-12. */
export function dashId(id: string): string {
  const h = id.replace(/-/g, "").toLowerCase();
  return h.length === 32 ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : id;
}

/** Pull a Notion page id (dashed) out of a URL, a 32-hex id, or a dashed uuid. */
export function extractNotionId(s: string): string | undefined {
  // Prefer the id at the end of the path (Notion slugs are "Title-<32hex>").
  let path = s;
  try { path = new URL(s).pathname; } catch { /* not a URL */ }
  const seg = path.split("/").filter(Boolean).pop() ?? "";
  const m = /([0-9a-f]{32})$/i.exec(seg) || UUID.exec(seg) || HEX32.exec(path) || UUID.exec(path);
  return m ? dashId(m[1]) : undefined;
}

/** Detect what the user pasted (or the active tab's URL). Returns null if it is
 *  neither a Notion nor a Drime page reference. */
export function parseSource(input: string): ParsedSource | null {
  const s = (input ?? "").trim();
  if (!s) return null;
  let url: URL | undefined;
  try { url = new URL(s); } catch { /* bare id */ }

  if (url) {
    const host = url.hostname.toLowerCase();
    if (host === "app.drime.cloud" || host.endsWith(".drime.cloud")) {
      const m = /\/dpages\/([0-9a-f-]{36})/i.exec(url.pathname) || UUID.exec(url.pathname);
      return m ? { kind: "drime", id: m[1].toLowerCase(), url: s } : null;
    }
    const published = host.endsWith(".notion.site");
    // notion.so is the classic host; the API now also returns app.notion.com/p/<slug>-<id> URLs.
    if (published || host === "notion.so" || host.endsWith(".notion.so") || host === "notion.com" || host.endsWith(".notion.com")) {
      // ?p=<id> is Notion's "peek" view of a sub-page; it wins over the path.
      const peek = url.searchParams.get("p");
      const id = (peek && extractNotionId(peek)) || extractNotionId(url.pathname);
      if (!id) return null;
      const origin = published ? url.origin : "https://www.notion.so";
      return { kind: "notion", id, origin, published, url: s };
    }
    return null;
  }

  // Bare ids: a dashed uuid is ambiguous (Notion also uses them), but Drime
  // notes are always dashed uuids while Notion ids are usually pasted as 32-hex.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return { kind: "drime", id: s.toLowerCase() };
  if (/^[0-9a-f]{32}$/i.test(s)) return { kind: "notion", id: dashId(s), origin: "https://www.notion.so", published: false };
  return null;
}
