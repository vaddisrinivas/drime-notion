/**
 * Stateful in-memory fake of the Drime Pages API, installed as globalThis.fetch.
 * Covers everything the adapters call: notes CRUD, note-databases (fields,
 * views, rows incl. merge-PUT), uploads. Optional knobs simulate the host:
 *  - `wafPattern`: a write whose JSON body matches it gets a 403 HTML challenge;
 *  - `failNext`: a list of statuses to return for the next N requests (e.g. 429).
 * Other URLs are passed to `passthrough` (another fake) or answered 404.
 *
 * Use:  const drime = installFakeDrime(); ... drime.notes / drime.dbs; drime.restore()
 */
export type FakeNote = { id: string; title: string; parent_id?: string; content_json: string; plain_text?: string; icon?: any; cover?: any; deleted?: boolean };
export type FakeDb = { id: string; note_id: string; title: string; fields: any[]; views: any[]; rows: { id: string; values: Record<string, any> }[] };

export const DRIME_BASE = "https://app.drime.cloud/api/v1";

export function installFakeDrime(opts: { wafPattern?: RegExp; passthrough?: typeof fetch; members?: { id: number; name: string; email?: string }[] } = {}) {
  const deletedFiles: string[] = [];
  let seq = 0;
  const id = (p: string) => `${p}-${(++seq).toString().padStart(4, "0")}-0000-4000-8000-000000000000`.slice(0, 36);
  const notes = new Map<string, FakeNote>();
  const dbs = new Map<string, FakeDb>();
  const uploads: string[] = [];
  const log: { method: string; path: string; body: any }[] = [];
  const failNext: number[] = [];
  const orig = globalThis.fetch;

  const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });

  const handler = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    if (!url.href.startsWith(DRIME_BASE)) {
      if (opts.passthrough) return opts.passthrough(input, init);
      return new Response("not found", { status: 404 });
    }
    let method = (init.method ?? "GET").toUpperCase();
    const override = url.searchParams.get("_method");
    if (method === "POST" && override) method = override.toUpperCase();
    const raw = typeof init.body === "string" ? init.body : undefined;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = url.pathname.replace("/api/v1", "");
    log.push({ method, path, body });

    if (failNext.length) {
      const st = failNext.shift()!;
      return st === 403 ? new Response("<!doctype html><title>Just a moment</title>", { status: 403 }) : json({ message: "simulated" }, st);
    }
    if (opts.wafPattern && raw && opts.wafPattern.test(raw)) return new Response("<!DOCTYPE html><html>blocked</html>", { status: 403 });

    let m: RegExpExecArray | null;
    if (path === "/users/me" && method === "GET") return json({ user: { id: 1, email: "fake@example.test" } });
    // uploads
    if (path === "/uploads" && method === "POST") {
      const fid = String(++seq); uploads.push(fid);
      const file = init.body instanceof FormData ? init.body.get("file") : null;
      const name = file && typeof file === "object" && "name" in file ? (file as File).name : "upload";
      const size = file && typeof file === "object" && "size" in file ? (file as File).size : 0;
      return json({ fileEntry: { id: fid, name, file_size: size, mime: (file as any)?.type ?? "" } });
    }
    if (path === "/file-entries/delete" && method === "POST") { for (const x of body.entryIds ?? []) deletedFiles.push(String(x)); return json({ status: "success" }); }
    if ((m = /^\/v1\/notes\/([^/]+)\/task-members$/.exec(path)) && method === "GET") return json({ members: opts.members ?? [] });
    // notes
    if (path === "/v1/notes" && method === "POST") {
      const n: FakeNote = { id: id("n"), title: body.title, parent_id: body.parent_id, content_json: "[]" };
      notes.set(n.id, n); return json({ note: n });
    }
    if (path === "/v1/notes" && method === "GET") return json({ notes: [...notes.values()].filter((n) => !n.deleted) });
    if ((m = /^\/v1\/notes\/([^/]+)$/.exec(path))) {
      const n = notes.get(m[1]);
      if (!n || n.deleted) return json({ message: "not found" }, 404);
      if (method === "GET") return json({ note: n });
      if (method === "PUT") {
        if (body.title !== undefined) n.title = body.title;
        if (body.content !== undefined) n.content_json = JSON.stringify(body.content);
        if (body.plain_text !== undefined) n.plain_text = body.plain_text;
        if (body.icon) n.icon = body.icon;
        if (body.cover) n.cover = body.cover;
        return json({ note: n });
      }
      if (method === "DELETE") { n.deleted = true; return json({ ok: true }); }
    }
    // databases
    if (path === "/v1/note-databases" && method === "POST") {
      const d: FakeDb = {
        id: id("d"), note_id: body.note_id, title: body.title,
        fields: [{ id: id("f"), name: "Name", type: "text", is_primary: true }],
        views: [{ id: id("v"), type: "grid", name: "Grid" }], rows: [],
      };
      dbs.set(d.id, d); return json({ database: d });
    }
    if ((m = /^\/v1\/note-databases\/([^/]+)(\/.*)?$/.exec(path))) {
      const d = dbs.get(m[1]);
      if (!d) return json({ message: "db not found" }, 404);
      const rest = m[2] ?? "";
      let mf: RegExpExecArray | null;
      if (!rest && method === "GET") return json({ database: { id: d.id, title: d.title, note_id: d.note_id }, fields: d.fields, views: d.views });
      if (rest === "/fields" && method === "POST") { const f = { id: id("f"), name: body.name, type: body.type, config: body.config }; d.fields.push(f); return json({ field: f }); }
      if ((mf = /^\/fields\/([^/]+)$/.exec(rest)) && method === "PUT") {
        const f = d.fields.find((x) => x.id === mf![1]);
        if (!f) return json({ message: "field not found" }, 404);
        for (const k of ["name", "type", "config"]) if (body[k] !== undefined) f[k] = body[k];
        return json({ field: f });
      }
      if (rest === "/views" && method === "POST") { const v = { id: id("v"), type: body.type, name: body.name }; d.views.push(v); return json({ view: v }); }
      let mv: RegExpExecArray | null;
      if ((mv = /^\/views\/([^/]+)$/.exec(rest)) && method === "PUT") { const v = d.views.find((x) => x.id === mv![1]); Object.assign(v ?? {}, body); return json({ view: v }); }
      if (rest === "/rows" && method === "GET") return json({ rows: d.rows });
      if (rest === "/rows" && method === "POST") { const r = { id: id("r"), values: { ...(body.values ?? {}) } }; d.rows.push(r); return json({ row: r }); }
      if ((mv = /^\/rows\/([^/]+)$/.exec(rest))) {
        const r = d.rows.find((x) => x.id === mv![1]);
        if (!r) return json({ message: "row not found" }, 404);
        if (method === "PUT") {
          for (const [k, v] of Object.entries(body.values ?? {})) { if (v === "" || v === null) delete r.values[k]; else r.values[k] = v; }
          return json({ row: r });
        }
        if (method === "DELETE") { d.rows = d.rows.filter((x) => x !== r); return json({ ok: true }); }
      }
    }
    return json({ message: `fake drime: no route ${method} ${path}` }, 404);
  };

  globalThis.fetch = handler as typeof fetch;
  return {
    notes, dbs, uploads, log, failNext, deletedFiles, handler,
    /** Body blocks currently stored for a note. */
    content(noteId: string): any[] { return JSON.parse(notes.get(noteId)?.content_json ?? "[]"); },
    childrenOf(noteId?: string): FakeNote[] { return [...notes.values()].filter((n) => n.parent_id === noteId && !n.deleted); },
    restore() { globalThis.fetch = orig; },
  };
}
