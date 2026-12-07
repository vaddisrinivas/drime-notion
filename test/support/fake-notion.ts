/**
 * Stateful in-memory fake of the official Notion REST API, installed as
 * globalThis.fetch. Covers what the adapters call: pages (create / get /
 * patch), block children (list with pagination / append), databases
 * (create / get / patch / query), comments and users. It ENFORCES the API
 * limits a real write hits, so a writer that violates them fails here too:
 *  - at most 100 children per append / create request;
 *  - at most two levels of nesting in one request;
 *  - at most 100 rich-text items per array and 2000 chars per text object;
 *  - property values must match the database schema (unknown property or
 *    wrong type -> 400 validation_error), relation targets must exist;
 *  - a database needs exactly one title property.
 * Knobs: `commentsStatus` (e.g. 403 = integration lacks read-comments),
 * `comments` (block id -> comment objects), `users` (id -> name).
 * Non-Notion urls go to `passthrough` (e.g. the fake Drime) or the previous
 * fetch.
 *
 * Use: const notion = installFakeNotion(); ... notion.pages / notion.dbs; notion.restore()
 */
export const NOTION_API = "https://api.notion.com/v1";

export type FakeBlock = { id: string; type: string; data: any; parent: string; children: string[] };
export type FakePage = { id: string; parent: any; properties: Record<string, any>; archived?: boolean; icon?: any; cover?: any; last_edited_time: string; url: string; children: string[] };
export type FakeDb = { id: string; parent: any; title: any[]; properties: Record<string, any>; is_inline: boolean; url: string };

class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, msg: string) { super(msg); this.status = status; this.code = code; }
}

export function installFakeNotion(opts: { commentsStatus?: number; comments?: Record<string, any[]>; users?: Record<string, string>; passthrough?: typeof fetch } = {}) {
  let seq = 0;
  const newId = () => { const n = (++seq).toString(16).padStart(12, "0"); return `0000000${seq % 10}-0000-4000-8000-${n}`; };
  const pages = new Map<string, FakePage>();
  const blocks = new Map<string, FakeBlock>();
  const dbs = new Map<string, FakeDb>();
  const log: { method: string; path: string; body: any }[] = [];
  const prev = globalThis.fetch;
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();

  const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });
  const fail = (status: number, code: string, message: string): never => { throw new ApiError(status, code, message); };

  // --- validation ---
  const checkRich = (rt: any, where: string) => {
    if (rt === undefined) return;
    if (!Array.isArray(rt)) fail(400, "validation_error", `${where} should be an array`);
    if (rt.length > 100) fail(400, "validation_error", `${where}.length should be ≤ 100`);
    for (const r of rt) {
      const c = r?.text?.content;
      if (typeof c === "string" && c.length > 2000) fail(400, "validation_error", `${where}.text.content.length should be ≤ 2000`);
    }
  };
  const validateBlocks = (list: any[], depth: number, where: string) => {
    if (!Array.isArray(list)) fail(400, "validation_error", `${where} should be an array`);
    if (list.length > 100) fail(400, "validation_error", `${where}.length should be ≤ 100, instead was ${list.length}`);
    for (const b of list) {
      const t = b?.type;
      if (!t || typeof b[t] !== "object") fail(400, "validation_error", `${where}: block without type body`);
      checkRich(b[t].rich_text, `${where}.${t}.rich_text`);
      checkRich(b[t].caption, `${where}.${t}.caption`);
      const kids = b[t].children;
      if (kids?.length) {
        // table rows / columns are structural and count as one level here
        if (depth >= 2 && t !== "table" && t !== "column_list" && t !== "column") fail(400, "validation_error", `${where}: nesting deeper than 2 levels in one request`);
        validateBlocks(kids, depth + 1, `${where}.${t}.children`);
      }
    }
  };
  const insertBlocks = (parentId: string, list: any[]): FakeBlock[] => {
    const out: FakeBlock[] = [];
    for (const b of list) {
      const t = b.type;
      const { children, ...data } = b[t];
      const fb: FakeBlock = { id: newId(), type: t, data, parent: parentId, children: [] };
      blocks.set(fb.id, fb);
      if (children?.length) fb.children = insertBlocks(fb.id, children).map((c) => c.id);
      out.push(fb);
    }
    return out;
  };
  const childList = (id: string): string[] => {
    if (pages.has(id)) return pages.get(id)!.children;
    if (blocks.has(id)) return blocks.get(id)!.children;
    return fail(404, "object_not_found", `Could not find block with ID: ${id}.`);
  };
  const readBlock = (b: FakeBlock) => ({ object: "block", id: b.id, type: b.type, [b.type]: b.data, has_children: b.children.length > 0, parent: { block_id: b.parent } });

  const readRich = (rt: any[]) => (rt ?? []).map((r: any) => ({ type: "text", ...r, plain_text: r.text?.content ?? r.plain_text ?? "", annotations: r.annotations ?? {} }));
  const readProps = (props: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(props ?? {})) {
      const type = Object.keys(v).find((x) => x !== "type" && x !== "id") ?? "rich_text";
      const val = v[type];
      out[k] = { type, [type]: type === "title" || type === "rich_text" ? readRich(val) : val };
    }
    return out;
  };
  const readPage = (p: FakePage) => ({ object: "page", id: p.id, parent: p.parent, properties: readProps(p.properties), archived: !!p.archived, url: p.url, last_edited_time: p.last_edited_time, icon: p.icon ?? null, cover: p.cover ?? null });
  const readDb = (d: FakeDb) => ({ object: "database", id: d.id, parent: d.parent, title: readRich(d.title), properties: Object.fromEntries(Object.entries(d.properties).map(([k, v]) => [k, { id: k, name: k, type: Object.keys(v)[0], ...v }])), is_inline: d.is_inline, url: d.url });

  const validateDbProps = (db: FakeDb, props: Record<string, any>) => {
    for (const [name, v] of Object.entries(props ?? {})) {
      const schema = db.properties[name];
      if (!schema) fail(400, "validation_error", `${name} is not a property that exists.`);
      const want = Object.keys(schema)[0];
      const got = Object.keys(v ?? {})[0];
      if (want !== got) fail(400, "validation_error", `${name} is expected to be ${want}.`);
      if (got === "title" || got === "rich_text") checkRich(v[got], `properties.${name}`);
      if (got === "relation") {
        for (const r of v.relation ?? []) {
          const p = pages.get(r.id);
          if (!p || p.parent?.database_id !== schema.relation.database_id) fail(400, "validation_error", `${name}: related page ${r.id} is not in database ${schema.relation.database_id}`);
        }
      }
    }
  };
  const validateSchema = (props: Record<string, any>, requireTitle: boolean) => {
    const titles = Object.values(props ?? {}).filter((v) => v && Object.keys(v)[0] === "title").length;
    if (requireTitle && titles !== 1) fail(400, "validation_error", "A database must have exactly one title property.");
    for (const [name, v] of Object.entries(props ?? {})) {
      if (v && "relation" in v && !dbs.has(v.relation.database_id)) fail(400, "validation_error", `${name}: relation database ${v.relation.database_id} not found`);
    }
  };

  const route = async (method: string, path: string, q: URLSearchParams, body: any): Promise<Response> => {
    let m: RegExpExecArray | null;
    if (path === "/pages" && method === "POST") {
      let parent = body.parent;
      if (parent?.page_id) { if (!pages.has(parent.page_id)) fail(404, "object_not_found", `Could not find page with ID: ${parent.page_id}.`); parent = { type: "page_id", page_id: parent.page_id }; }
      else if (parent?.database_id) {
        const db = dbs.get(parent.database_id); if (!db) fail(404, "object_not_found", `Could not find database with ID: ${parent.database_id}.`);
        validateDbProps(db!, body.properties); parent = { type: "database_id", database_id: parent.database_id };
      } else fail(400, "validation_error", "parent is required");
      if (body.children) validateBlocks(body.children, 1, "body.children");
      const p: FakePage = { id: newId(), parent, properties: body.properties ?? {}, icon: body.icon, cover: body.cover, last_edited_time: now(), url: "", children: [] };
      p.url = `https://www.notion.so/${p.id.replace(/-/g, "")}`;
      pages.set(p.id, p);
      if (parent.page_id) { const host = pages.get(parent.page_id)!; const cb: FakeBlock = { id: p.id, type: "child_page", data: { title: "" }, parent: parent.page_id, children: [] }; blocks.set(`cp-${p.id}`, cb); host.children.push(`cp-${p.id}`); }
      if (body.children?.length) p.children = insertBlocks(p.id, body.children).map((b) => b.id);
      return json(readPage(p));
    }
    if ((m = /^\/pages\/([^/]+)$/.exec(path))) {
      const p = pages.get(m[1]); if (!p) fail(404, "object_not_found", `Could not find page with ID: ${m[1]}.`);
      if (method === "GET") return json(readPage(p!));
      if (method === "PATCH") {
        if (body.archived !== undefined) p!.archived = !!body.archived;
        if (body.properties) {
          if (p!.parent?.database_id) validateDbProps(dbs.get(p!.parent.database_id)!, body.properties);
          Object.assign(p!.properties, body.properties);
        }
        p!.last_edited_time = now();
        return json(readPage(p!));
      }
    }
    if ((m = /^\/blocks\/([^/]+)\/children$/.exec(path))) {
      const list = childList(m[1]);
      if (method === "GET") {
        const size = Math.min(Number(q.get("page_size") ?? 100), 100);
        const start = Number(q.get("start_cursor") ?? 0);
        const slice = list.slice(start, start + size).map((id) => blocks.get(id)!).map((b) => b.type === "child_page" ? { object: "block", id: b.id, type: "child_page", child_page: { title: "" }, has_children: false } : b.type === "child_database" ? { object: "block", id: b.id, type: "child_database", child_database: b.data, has_children: false } : readBlock(b));
        const more = start + size < list.length;
        return json({ object: "list", results: slice, has_more: more, next_cursor: more ? String(start + size) : null });
      }
      if (method === "PATCH") {
        validateBlocks(body.children, 1, "body.children");
        const made = insertBlocks(m[1], body.children);
        list.push(...made.map((b) => b.id));
        return json({ object: "list", results: made.map(readBlock) });
      }
    }
    if (path === "/databases" && method === "POST") {
      const pid = body.parent?.page_id;
      if (!pid || !pages.has(pid)) fail(404, "object_not_found", `Could not find page with ID: ${pid}.`);
      validateSchema(body.properties, true);
      checkRich(body.title, "title");
      const d: FakeDb = { id: newId(), parent: { type: "page_id", page_id: pid }, title: body.title ?? [], properties: structuredClone(body.properties), is_inline: !!body.is_inline, url: "" };
      d.url = `https://www.notion.so/${d.id.replace(/-/g, "")}`;
      dbs.set(d.id, d);
      // The database shows up as a child_database block at the end of the parent.
      const cb: FakeBlock = { id: d.id, type: "child_database", data: { title: (body.title ?? []).map((r: any) => r.text?.content ?? "").join("") }, parent: pid, children: [] };
      blocks.set(`cd-${d.id}`, cb);
      pages.get(pid)!.children.push(`cd-${d.id}`);
      return json(readDb(d));
    }
    if ((m = /^\/databases\/([^/]+)$/.exec(path))) {
      const d = dbs.get(m[1]); if (!d) fail(404, "object_not_found", `Could not find database with ID: ${m[1]}.`);
      if (method === "GET") return json(readDb(d!));
      if (method === "PATCH") {
        const next = { ...d!.properties };
        for (const [name, v] of Object.entries(body.properties ?? {})) {
          if (v === null) { if (Object.keys(next[name] ?? {})[0] === "title") fail(400, "validation_error", "cannot remove the title property"); delete next[name]; continue; }
          const val: any = v;
          if (val.name && Object.keys(val).length === 1) { const cur = next[name]; delete next[name]; next[val.name] = cur; continue; }
          next[name] = val;
        }
        validateSchema(next, true);
        d!.properties = next;
        return json(readDb(d!));
      }
    }
    if ((m = /^\/databases\/([^/]+)\/query$/.exec(path)) && method === "POST") {
      if (!dbs.has(m[1])) fail(404, "object_not_found", `Could not find database with ID: ${m[1]}.`);
      const rows = [...pages.values()].filter((p) => p.parent?.database_id === m![1] && !p.archived);
      const size = Math.min(body?.page_size ?? 100, 100);
      const start = Number(body?.start_cursor ?? 0);
      const more = start + size < rows.length;
      return json({ object: "list", results: rows.slice(start, start + size).map(readPage), has_more: more, next_cursor: more ? String(start + size) : null });
    }
    if (path === "/comments" && method === "GET") {
      if (opts.commentsStatus && opts.commentsStatus !== 200) fail(opts.commentsStatus, "restricted_resource", "Insufficient permissions for this endpoint.");
      return json({ object: "list", results: opts.comments?.[q.get("block_id") ?? ""] ?? [], has_more: false, next_cursor: null });
    }
    if ((m = /^\/users\/([^/]+)$/.exec(path)) && method === "GET") {
      const name = opts.users?.[m[1]];
      if (!name) fail(404, "object_not_found", "user not found");
      return json({ object: "user", id: m[1], name });
    }
    return fail(400, "invalid_request_url", `fake notion: no route ${method} ${path}`);
  };

  const handler = async (input: any, init: any = {}): Promise<Response> => {
    const href = typeof input === "string" ? input : input.url ?? String(input);
    if (!href.startsWith(NOTION_API)) return (opts.passthrough ?? prev)(input, init);
    const url = new URL(href);
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace("/v1", "");
    log.push({ method, path, body });
    try { return await route(method, path, url.searchParams, body); }
    catch (e: any) {
      if (e instanceof ApiError) return json({ object: "error", status: e.status, code: e.code, message: e.message }, e.status);
      throw e;
    }
  };

  globalThis.fetch = handler as typeof fetch;
  return {
    pages, blocks, dbs, log, handler,
    /** Create a root page (the sandbox parent). */
    root(title = "Sandbox"): string {
      const p: FakePage = { id: newId(), parent: { type: "workspace" }, properties: { title: { title: [{ type: "text", text: { content: title } }] } }, last_edited_time: now(), url: "", children: [] };
      p.url = `https://www.notion.so/${p.id.replace(/-/g, "")}`;
      pages.set(p.id, p);
      return p.id;
    },
    /** Block tree under a page/block as {type, text, children}. */
    tree(id: string): any[] {
      return childList(id).map((bid) => {
        const b = blocks.get(bid)!;
        const text = (b.data?.rich_text ?? []).map((r: any) => r.text?.content ?? "").join("");
        return { type: b.type, text, data: b.data, ...(b.children.length ? { children: this.tree(b.id) } : {}) };
      });
    },
    rowsOf(dbId: string): FakePage[] { return [...pages.values()].filter((p) => p.parent?.database_id === dbId); },
    titleOf(p: FakePage): string { const t = Object.values(p.properties).find((v: any) => v.title) as any; return (t?.title ?? []).map((r: any) => r.text?.content ?? "").join(""); },
    restore() { globalThis.fetch = prev; },
  };
}
