import type { IRDatabase, IRProperty, IRPropertyType, IRRow, IRCell, IROption } from "../ir.ts";

/** Notion database (schema object + queried row pages) -> IR. */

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
  relation: "relation",
  rollup: "rollup",
  created_time: "date",
  last_edited_time: "date",
  formula: "text",
};

function plain(rich: any[] | undefined): string {
  return Array.isArray(rich) ? rich.map((r) => r.plain_text ?? r.text?.content ?? "").join("") : "";
}

function optionsOf(def: any): IROption[] | undefined {
  const o = def.select?.options ?? def.multi_select?.options ?? def.status?.options;
  if (!Array.isArray(o)) return undefined;
  return o.map((x: any) => ({ name: x.name, color: x.color }));
}

export function notionSchemaToIR(def: any): IRProperty[] {
  const props: IRProperty[] = [];
  const entries = def.properties ?? {};
  for (const name of Object.keys(entries)) {
    const p = entries[name];
    const type = PROP_TYPE[p.type] ?? "text";
    props.push({
      name,
      type,
      isTitle: p.type === "title",
      options: optionsOf(p),
    });
  }
  return props;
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
    case "relation": return (p.relation ?? []).map((r: any) => r.id).join(", ");
    case "rollup": return p.rollup?.number ?? plain(p.rollup?.array?.flatMap?.((x: any) => x[x.type]) ) ?? null;
    case "formula": return p.formula?.string ?? p.formula?.number ?? null;
    case "created_time": return p.created_time ?? null;
    case "last_edited_time": return p.last_edited_time ?? null;
    default: return null;
  }
}

export function notionRowsToIR(def: any, pages: any[]): IRRow[] {
  const names = Object.keys(def.properties ?? {});
  const titleName = names.find((n) => def.properties[n].type === "title");
  return pages.map((pg) => {
    const props = pg.properties ?? {};
    const cells: Record<string, IRCell> = {};
    let title = "";
    for (const name of names) {
      if (name === titleName) { title = String(cellValue(props[name]) ?? ""); continue; }
      cells[name] = cellValue(props[name]);
    }
    return { title: title || "Untitled", cells };
  });
}

export function notionDatabaseToIR(def: any, pages: any[]): IRDatabase {
  return {
    title: plain(def.title) || "Imported database",
    icon: def.icon?.emoji,
    properties: notionSchemaToIR(def),
    rows: notionRowsToIR(def, pages),
    sourceId: def.id,
    sourceUrl: def.url,
  };
}
