/**
 * Notion-API-compatible routing, backed by Drime. Pure request→response logic
 * (no HTTP binding) so it is unit-testable in-process. server.ts wraps this in
 * an http listener.
 *
 * Implemented subset (what Notion SDKs commonly call):
 *   GET   /v1/users/me
 *   POST  /v1/pages                 (parent.page_id -> page; parent.database_id -> row)
 *   GET   /v1/pages/:id
 *   GET   /v1/blocks/:id/children
 *   PATCH /v1/blocks/:id/children   (append)
 *   POST  /v1/search
 *   GET   /v1/databases/:id
 *   POST  /v1/databases/:id/query
 */
import {
  DrimeClient, DrimeTarget, DrimeSource,
  pageToBlockNote, blockNoteDocToIR, notionBlocksToIR,
  type IRPage, type IRBlock,
  irBlocksToNotion,
} from "../../core/src/index.ts";

export function drimeFromEnv(): DrimeClient {
  return new DrimeClient({
    token: process.env.DRIME_API_TOKEN ?? "",
    base: process.env.DRIME_BASE,
    workspaceId: process.env.DRIME_WORKSPACE_ID ? Number(process.env.DRIME_WORKSPACE_ID) : 0,
  });
}

function titleProp(text: string) {
  return { title: { id: "title", type: "title", title: [{ type: "text", text: { content: text }, plain_text: text }] } };
}
function notionPage(id: string, title: string, url: string) {
  const now = new Date().toISOString();
  return { object: "page", id, created_time: now, last_edited_time: now, url, archived: false, properties: titleProp(title) };
}
function blockList(results: unknown[]) {
  return { object: "list", results, has_more: false, next_cursor: null };
}
function titleFromProperties(properties: any): string {
  if (!properties) return "Untitled";
  for (const k of Object.keys(properties)) {
    const p = properties[k];
    if (p?.title) return (p.title ?? []).map((r: any) => r.plain_text ?? r.text?.content ?? "").join("") || "Untitled";
  }
  return "Untitled";
}

export type FacadeResponse = { status: number; json: any };

export async function handle(method: string, path: string, body: any): Promise<FacadeResponse> {
  const d = drimeFromEnv();
  const src = new DrimeSource(d);
  const tgt = new DrimeTarget(d);

  if (method === "GET" && path === "/v1/users/me")
    return { status: 200, json: { object: "user", id: "drime-bot", name: "Drime (via facade)", type: "bot", bot: {} } };

  if (method === "POST" && path === "/v1/pages") {
    const parent = body.parent ?? {};
    const title = titleFromProperties(body.properties);
    if (parent.database_id) {
      const schema = await d.getDatabase(parent.database_id);
      const primary = schema.fields.find((f: any) => f.is_primary) ?? schema.fields[0];
      const values: Record<string, unknown> = {};
      if (primary) values[primary.id] = title;
      const row = await d.createRow(parent.database_id, values);
      return { status: 200, json: { object: "page", id: row.id, parent: { type: "database_id", database_id: parent.database_id }, properties: titleProp(title) } };
    }
    const irBlocks: IRBlock[] = notionBlocksToIR(body.children ?? []);
    const page: IRPage = { title, blocks: irBlocks };
    const res = await tgt.writePage(page);
    return { status: 200, json: notionPage(res.id, res.title, res.url) };
  }

  let m = /^\/v1\/pages\/([^/]+)$/.exec(path);
  if (method === "GET" && m) {
    const page = await src.getPage(m[1]);
    return { status: 200, json: notionPage(m[1], page.title, d.pageUrl(m[1])) };
  }

  m = /^\/v1\/blocks\/([^/]+)\/children$/.exec(path);
  if (method === "GET" && m) {
    const page = await src.getPage(m[1]);
    return { status: 200, json: blockList(irBlocksToNotion(page.blocks)) };
  }
  if (method === "PATCH" && m) {
    const id = m[1];
    const note = await d.getNote(id);
    let existing: any[] = [];
    try { existing = JSON.parse(note.content_json ?? "[]"); } catch { existing = []; }
    const appended = pageToBlockNote({ title: note.title ?? "", blocks: notionBlocksToIR(body.children ?? []) });
    await d.writeContent(id, [...existing, ...appended], note.title ?? "Untitled", "");
    return { status: 200, json: blockList(irBlocksToNotion(blockNoteDocToIR(appended))) };
  }

  if (method === "POST" && path === "/v1/search") {
    const pages = (await src.listPages()).map((p) => notionPage(p.id, p.title, p.url ?? d.pageUrl(p.id)));
    const q = (body.query ?? "").toLowerCase();
    const results = q ? pages.filter((p) => titleFromProperties(p.properties).toLowerCase().includes(q)) : pages;
    return { status: 200, json: { object: "list", results, has_more: false, next_cursor: null } };
  }

  m = /^\/v1\/databases\/([^/]+)$/.exec(path);
  if (method === "GET" && m) {
    const schema = await d.getDatabase(m[1]);
    const properties: any = {};
    for (const f of schema.fields) properties[f.name] = { id: f.id, name: f.name, type: f.is_primary ? "title" : f.type };
    return { status: 200, json: { object: "database", id: m[1], title: [{ type: "text", plain_text: "Database" }], properties } };
  }

  m = /^\/v1\/databases\/([^/]+)\/query$/.exec(path);
  if (method === "POST" && m) {
    const schema = await d.getDatabase(m[1]);
    const view = (schema.views[0] ?? {}).id;
    const rows = await d.listRows(m[1], view);
    const primary = schema.fields.find((f: any) => f.is_primary) ?? schema.fields[0];
    const results = rows.map((r: any) => ({ object: "page", id: r.id, properties: titleProp(String((r.values ?? {})[primary?.id] ?? "")) }));
    return { status: 200, json: { object: "list", results, has_more: false, next_cursor: null } };
  }

  return { status: 404, json: { object: "error", status: 404, code: "object_not_found", message: `No facade route for ${method} ${path}` } };
}
