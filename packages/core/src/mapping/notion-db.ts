import type { IRDatabase, IRProperty, IRPropertyType, IRRow, IRCell, IROption } from "../ir.ts";

/** Notion database (schema object + queried row pages) -> IR.
 *
 *  - status: a select whose options are ordered group by group (To-do, In
 *    progress, Complete) with `group` recorded on each option;
 *  - formula / rollup: the computed value is kept as a snapshot (number when
 *    every value is numeric, else text) and the property is flagged `computed`;
 *  - relation: cells hold the related page ids (titles when a resolver filled
 *    them in) and `row.relations` keeps the ids for a later relations pass;
 *  - people: names as text, plus `row.people` with ids/emails for mapping.
 *  The official API exposes no database views (filters/sorts/groups); those
 *  come only from the public scrape. */

const PROP_TYPE: Record<string, IRPropertyType> = {
  title: "text",
  rich_text: "text",
  number: "number",
  select: "select",
  status: "select",
  multi_select: "multi_select",
  date: "date",
  checkbox: "checkbox",
  url: "url",
  email: "email",
  phone_number: "phone",
  people: "person",
  created_by: "person",
  last_edited_by: "person",
  files: "files",
  relation: "relation",
  rollup: "rollup",
  created_time: "date",
  last_edited_time: "date",
  formula: "text",
  unique_id: "text",
};

function plain(rich: any[] | undefined): string {
  return Array.isArray(rich) ? rich.map((r) => r.plain_text ?? r.text?.content ?? "").join("") : "";
}

function optionsOf(def: any): IROption[] | undefined {
  if (def.type === "status" && Array.isArray(def.status?.options)) {
    const opts: any[] = def.status.options;
    const groups: any[] = Array.isArray(def.status.groups) ? def.status.groups : [];
    if (!groups.length) return opts.map((x) => ({ name: x.name, color: x.color }));
    const byId = new Map(opts.map((o) => [o.id, o] as const));
    const out: IROption[] = [];
    const used = new Set<string>();
    for (const g of groups) {
      for (const oid of g.option_ids ?? []) {
        const o = byId.get(oid); if (!o || used.has(oid)) continue;
        used.add(oid); out.push({ name: o.name, color: o.color, group: g.name });
      }
    }
    for (const o of opts) if (!used.has(o.id)) out.push({ name: o.name, color: o.color });
    return out;
  }
  const o = def.select?.options ?? def.multi_select?.options;
  if (!Array.isArray(o)) return undefined;
  return o.map((x: any) => ({ name: x.name, color: x.color }));
}

export function notionSchemaToIR(def: any): IRProperty[] {
  const props: IRProperty[] = [];
  const entries = def.properties ?? {};
  for (const name of Object.keys(entries)) {
    const p = entries[name];
    const type = PROP_TYPE[p.type] ?? "text";
    const prop: IRProperty = { name, type, isTitle: p.type === "title", options: optionsOf(p) };
    if (p.type !== "title" && PROP_TYPE[p.type] && !(p.type in SAME)) prop.sourceType = p.type;
    if (p.type === "formula" || p.type === "rollup") prop.computed = p.type;
    if (p.type === "relation" && p.relation?.database_id) prop.relationDbSourceId = p.relation.database_id;
    if (typeof p.description === "string" && p.description) prop.description = p.description;
    props.push(prop);
  }
  return props;
}
// Notion types whose IR type is the same name (no sourceType needed).
const SAME: Record<string, true> = { number: true, select: true, multi_select: true, date: true, checkbox: true, url: true, email: true, relation: true, rollup: true, files: true, rich_text: true };

function dateText(d: any): string | null {
  if (!d?.start) return null;
  return d.end ? `${d.start} → ${d.end}` : d.start;
}

function formulaValue(f: any): IRCell {
  switch (f?.type) {
    case "string": return f.string ?? null;
    case "number": return f.number ?? null;
    case "boolean": return f.boolean == null ? null : (f.boolean ? "true" : "false");
    case "date": return dateText(f.date);
    default: return f?.string ?? f?.number ?? null;
  }
}

function rollupItem(x: any): string {
  switch (x?.type) {
    case "title": return plain(x.title);
    case "rich_text": return plain(x.rich_text);
    case "number": return x.number == null ? "" : String(x.number);
    case "select": return x.select?.name ?? "";
    case "status": return x.status?.name ?? "";
    case "multi_select": return (x.multi_select ?? []).map((o: any) => o.name).join(", ");
    case "date": return dateText(x.date) ?? "";
    case "checkbox": return x.checkbox ? "true" : "false";
    case "url": return x.url ?? "";
    case "email": return x.email ?? "";
    case "phone_number": return x.phone_number ?? "";
    case "people": return (x.people ?? []).map((u: any) => u.name ?? u.id).join(", ");
    case "relation": return (x.relation ?? []).map((r: any) => r.id).join(", ");
    case "formula": { const v = formulaValue(x.formula); return v == null ? "" : String(v); }
    default: return "";
  }
}

function rollupValue(r: any): IRCell {
  switch (r?.type) {
    case "number": return r.number ?? null;
    case "date": return dateText(r.date);
    case "array": { const s = (r.array ?? []).map(rollupItem).filter(Boolean).join(", "); return s || null; }
    default: return r?.number ?? null;
  }
}

function filesOf(p: any): string[] | null {
  const urls = (p.files ?? []).map((f: any) => f.file?.url ?? f.external?.url).filter(Boolean);
  return urls.length ? urls : null;
}

function cellValue(p: any): IRCell {
  switch (p?.type) {
    case "title": return plain(p.title);
    case "rich_text": return plain(p.rich_text);
    case "number": return p.number ?? null;
    case "select": return p.select?.name ?? null;
    case "status": return p.status?.name ?? null;
    case "multi_select": return (p.multi_select ?? []).map((o: any) => o.name);
    case "date": return p.date?.start ?? null;
    case "checkbox": return !!p.checkbox;
    case "url": return p.url ?? null;
    case "email": return p.email ?? null;
    case "phone_number": return p.phone_number ?? null;
    case "people": return (p.people ?? []).map((u: any) => u.name ?? u.id).join(", ");
    case "created_by": case "last_edited_by": { const u = p[p.type]; return u ? (u.name ?? u.id ?? null) : null; }
    case "files": return filesOf(p);
    case "relation": return (p.relation ?? []).map((r: any) => r.id).join(", ");
    case "rollup": return rollupValue(p.rollup);
    case "formula": return formulaValue(p.formula);
    case "created_time": return p.created_time ?? null;
    case "last_edited_time": return p.last_edited_time ?? null;
    case "unique_id": return p.unique_id?.number == null ? null : `${p.unique_id.prefix ? p.unique_id.prefix + "-" : ""}${p.unique_id.number}`;
    default: return null;
  }
}

function peopleOf(p: any): { name: string; email?: string; id?: string }[] | undefined {
  const list = p?.type === "people" ? p.people : (p?.type === "created_by" || p?.type === "last_edited_by") ? [p[p.type]].filter(Boolean) : undefined;
  if (!Array.isArray(list)) return undefined;
  return list.map((u: any) => ({ name: u.name ?? u.id ?? "", ...(u.person?.email ? { email: u.person.email } : {}), ...(u.id ? { id: u.id } : {}) }));
}

export function notionRowsToIR(def: any, pages: any[]): IRRow[] {
  const names = Object.keys(def.properties ?? {});
  const titleName = names.find((n) => def.properties[n].type === "title");
  return pages.map((pg) => {
    const props = pg.properties ?? {};
    const cells: Record<string, IRCell> = {};
    const relations: Record<string, string[]> = {};
    const people: Record<string, { name: string; email?: string; id?: string }[]> = {};
    let title = "";
    for (const name of names) {
      if (name === titleName) { title = String(cellValue(props[name]) ?? ""); continue; }
      const p = props[name];
      cells[name] = cellValue(p);
      if (p?.type === "relation") relations[name] = (p.relation ?? []).map((r: any) => r.id);
      const ppl = peopleOf(p); if (ppl) people[name] = ppl;
    }
    const row: IRRow = { title: title || "Untitled", cells };
    if (Object.keys(relations).length) row.relations = relations;
    if (Object.keys(people).length) row.people = people;
    if (pg.id) row.sourceId = pg.id;
    if (pg.last_edited_time) row.editedAt = pg.last_edited_time;
    return row;
  });
}

/** Formula / rollup columns whose every value is numeric become numbers. */
export function settleComputedTypes(db: IRDatabase): void {
  for (const p of db.properties) {
    if (!p.computed) continue;
    const vals = db.rows.map((r) => r.cells[p.name]).filter((v) => v !== null && v !== undefined && v !== "");
    p.type = vals.length && vals.every((v) => typeof v === "number") ? "number" : "text";
    if (p.type === "text") for (const r of db.rows) { const v = r.cells[p.name]; if (typeof v === "number") r.cells[p.name] = String(v); }
  }
}

export function notionDatabaseToIR(def: any, pages: any[]): IRDatabase {
  const db: IRDatabase = {
    title: plain(def.title) || "Imported database",
    icon: def.icon?.emoji,
    properties: notionSchemaToIR(def),
    rows: notionRowsToIR(def, pages),
    sourceId: def.id,
    sourceUrl: def.url,
  };
  settleComputedTypes(db);
  return db;
}
