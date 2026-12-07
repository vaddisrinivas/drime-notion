import type { IRDatabase, IRProperty, IRCell, IRRow } from "../ir.ts";

/**
 * IR database -> Notion database create payloads (the reverse of notion-db.ts).
 * Produces (a) a `properties` schema object for POST /v1/databases and (b) a
 * per-row `properties` object for POST /v1/pages into that database.
 *
 * Types Notion can't accept by value on create — people (needs user ids),
 * rollup/formula (computed) — degrade to rich_text so the data is preserved as
 * readable text rather than dropped. A relation becomes a real Notion relation
 * only when `opts.relations` knows the created target database (and the row
 * map knows the created target rows); otherwise it is rich_text too.
 */

export type NotionRelationOptions = {
  /** source database id -> created Notion database id */
  dbTarget?: (sourceDbId: string) => string | undefined;
  /** source row id -> created Notion page id */
  rowTarget?: (sourceRowId: string) => string | undefined;
};

function isRealRelation(p: IRProperty, opts?: NotionRelationOptions): string | undefined {
  if (p.type !== "relation" || !p.relationDbSourceId || !opts?.dbTarget) return undefined;
  return opts.dbTarget(p.relationDbSourceId);
}

/** Schema config for one non-title property. Option colors are omitted so Notion
 *  auto-assigns valid ones (IR colors may not be in Notion's palette). */
function schemaConfig(p: IRProperty, opts?: NotionRelationOptions): Record<string, unknown> {
  const rel = isRealRelation(p, opts);
  if (rel) return { relation: { database_id: rel, single_property: {} } };
  switch (p.type) {
    case "number": return { number: {} };
    case "select": return { select: { options: (p.options ?? []).map((o) => ({ name: o.name })) } };
    case "multi_select": return { multi_select: { options: (p.options ?? []).map((o) => ({ name: o.name.replace(/,/g, " ") })) } };
    case "date": return { date: {} };
    case "checkbox": return { checkbox: {} };
    case "url": return { url: {} };
    case "email": return { email: {} };
    case "phone": return { phone_number: {} };
    case "files": return { files: {} };
    default: return { rich_text: {} }; // text, person, relation, rollup, formula
  }
}

function richText(s: string): any {
  return { rich_text: s ? [{ type: "text", text: { content: s.slice(0, 2000) } }] : [] };
}

/** One cell value -> a Notion property value object. */
function propValue(p: IRProperty, v: IRCell): Record<string, unknown> {
  const empty = v == null || v === "";
  switch (p.type) {
    case "number": {
      const n = typeof v === "number" ? v : Number(v);
      return { number: empty || Number.isNaN(n) ? null : n };
    }
    case "select": return { select: empty ? null : { name: String(v).slice(0, 100) } };
    case "multi_select": {
      const list = Array.isArray(v) ? v : empty ? [] : String(v).split(",").map((s) => s.trim());
      return { multi_select: list.filter(Boolean).map((name) => ({ name: String(name).replace(/,/g, " ").slice(0, 100) })) };
    }
    case "date": {
      if (empty) return { date: null };
      const [start, end] = String(v).split(" → ");
      return { date: end ? { start, end } : { start } };
    }
    case "checkbox": return { checkbox: !!v };
    case "url": return { url: empty ? null : String(v) };
    case "email": return { email: empty ? null : String(v) };
    case "phone": return { phone_number: empty ? null : String(v) };
    case "files": {
      const urls = (Array.isArray(v) ? v : empty ? [] : [String(v)]).map(String).filter((u) => /^https?:\/\//i.test(u));
      return { files: urls.map((url) => ({ type: "external", name: (url.split(/[?#]/)[0].split("/").pop() || "file").slice(0, 100), external: { url } })) };
    }
    default: return richText(empty ? "" : Array.isArray(v) ? v.join(", ") : String(v));
  }
}

/** Ensure exactly one title property; synthesize "Name" if the IR has none. */
export function normalizeDbProps(db: IRDatabase): { props: IRProperty[]; titleName: string } {
  const props = db.properties.slice();
  let title = props.find((p) => p.isTitle);
  if (!title) { title = { name: "Name", type: "text", isTitle: true }; props.unshift(title); }
  return { props, titleName: title.name };
}

/** Notion `properties` schema for POST /v1/databases. */
export function irSchemaToNotion(db: IRDatabase, opts?: NotionRelationOptions): { schema: Record<string, unknown>; titleName: string } {
  const { props, titleName } = normalizeDbProps(db);
  const schema: Record<string, unknown> = {};
  for (const p of props) schema[p.name] = p.isTitle ? { title: {} } : schemaConfig(p, opts);
  return { schema, titleName };
}

/** Notion relation value for one row's relation cell (resolved rows only). */
export function relationValue(row: Pick<IRRow, "relations">, prop: string, opts: NotionRelationOptions): { relation: { id: string }[] } {
  const ids = (row.relations?.[prop] ?? []).map((s) => opts.rowTarget?.(s)).filter((x): x is string => !!x);
  return { relation: ids.slice(0, 100).map((id) => ({ id })) };
}

/** Notion `properties` for one row page (POST /v1/pages into the database). */
export function irRowToNotion(db: IRDatabase, row: { title: string; cells: Record<string, IRCell>; relations?: Record<string, string[]> }, opts?: NotionRelationOptions): Record<string, unknown> {
  const { props, titleName } = normalizeDbProps(db);
  const out: Record<string, unknown> = {
    [titleName]: { title: [{ type: "text", text: { content: (row.title || "Untitled").slice(0, 2000) } }] },
  };
  for (const p of props) {
    if (p.isTitle) continue;
    if (isRealRelation(p, opts)) { out[p.name] = relationValue(row, p.name, opts!); continue; }
    if (!(p.name in row.cells)) continue;
    out[p.name] = propValue(p, row.cells[p.name]);
  }
  return out;
}
