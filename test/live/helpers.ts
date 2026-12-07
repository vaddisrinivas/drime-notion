/**
 * Live-test helpers. Live tests hit real Drime / Notion with the tokens in
 * .env and MUST clean up after themselves:
 *  - every created resource is tagged with RUN (a per-run prefix) and
 *    registered with `track*`, and `cleanup()` (run in test `after`) moves
 *    Drime notes to the trash and archives Notion pages (both recoverable);
 *  - Notion writes go only under NOTION_TEST_PARENT (a sandbox page).
 * Tests skip (not fail) when the credentials they need are absent.
 */
import { DrimeClient, NotionClient } from "../../packages/core/src/index.ts";

export const RUN = `dn-live-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
export const PUBLIC_DB_URL = "https://thetechcruise.notion.site/5b4fb8091de64d399bd48ce6713489d7";

export const hasDrime = !!process.env.DRIME_API_TOKEN;
export const hasNotion = !!process.env.NOTION_TOKEN && !!process.env.NOTION_TEST_PARENT;
export const skipDrime = hasDrime ? false : "DRIME_API_TOKEN not set";
export const skipNotion = hasNotion ? false : "NOTION_TOKEN / NOTION_TEST_PARENT not set";

export const drime = () => new DrimeClient({
  token: process.env.DRIME_API_TOKEN ?? "", base: process.env.DRIME_BASE,
  workspaceId: Number(process.env.DRIME_WORKSPACE_ID) || 0,
});
export const notion = () => new NotionClient({ token: process.env.NOTION_TOKEN ?? "", version: process.env.NOTION_VERSION });
export const sandbox = () => process.env.NOTION_TEST_PARENT!;

const drimeNotes: string[] = [];
const notionPages: string[] = [];
export function trackDrimeNote(id: string) { drimeNotes.push(id); return id; }
export function trackNotionPage(id: string) { notionPages.push(id); return id; }

export async function cleanup() {
  const errors: string[] = [];
  for (const id of drimeNotes.splice(0).reverse()) {
    try { await drime().deleteNote(id); } catch (e: any) { if (!/404/.test(String(e?.message))) errors.push(`drime ${id}: ${e?.message}`); }
  }
  for (const id of notionPages.splice(0).reverse()) {
    try { await notion().patch(`/pages/${id}`, { archived: true }); } catch (e: any) { errors.push(`notion ${id}: ${e?.message}`); }
  }
  if (errors.length) console.error("live cleanup errors:\n  " + errors.join("\n  "));
}

/** Read a Notion page's block tree back as {type, text, children}. */
export async function readNotionTree(id: string): Promise<any[]> {
  const kids = await notion().listChildren(id);
  const out: any[] = [];
  for (const b of kids) {
    const rt = b[b.type]?.rich_text ?? [];
    out.push({
      type: b.type,
      text: rt.map((r: any) => r.plain_text).join(""),
      ...(b.has_children && b.type !== "child_page" ? { children: await readNotionTree(b.id) } : {}),
    });
  }
  return out;
}
