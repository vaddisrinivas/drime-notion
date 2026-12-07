import type { IRPage, IRBlock, IRInline, IRDatabase, IRProperty, IRPropertyType, IRCell, IRView, IRFilter, IRFilterOperator, IRDatabaseViewType, IRFileKind } from "../ir.ts";
import { readableDate } from "../ir.ts";
import type { SourceAdapter } from "./types.ts";
import { isDirectFileUrl, syncedPointer } from "../mapping/notion-to-ir.ts";
import { fileNameOf } from "../mapping/ir-to-blocknote.ts";

/**
 * Public-Notion source: reads a PUBLISHED Notion page (notion.site) via its
 * public page API — no integration token required. Converts Notion's internal
 * "recordMap" block format to IR.
 *
 * Note: this reads only public pages the user is entitled to view. For private
 * pages, full databases and recursive sub-pages, use the official NotionSource
 * (token) instead.
 */

function dashId(id: string): string {
  const h = id.replace(/-/g, "");
  if (h.length !== 32) return id;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Notion rich text: [[text, [[fmt,...],...]], ...] -> IRInline[]
// An optional resolver turns ‣ page/person mentions into their readable name.
function parseRich(title: any, resolve?: (id: string) => string | null, origin?: string): IRInline[] {
  if (!Array.isArray(title)) return [];
  const out: IRInline[] = [];
  for (const seg of title) {
    const text: string = seg[0] ?? "";
    const fmts: any[] = seg[1] ?? [];
    if (text === "‣") {
      // inline mention: a page (link to it), a person (their name) or a date
      // (readable text). Page mentions keep the source id so a migrator can
      // re-point the link at the migrated page.
      const ref = Array.isArray(fmts) ? fmts.find((f: any) => f[0] === "p" || f[0] === "u" || f[0] === "d") : undefined;
      if (ref?.[0] === "d" && ref[1]?.start_date) {
        const d = ref[1];
        const start = d.start_time ? `${d.start_date}T${d.start_time}` : d.start_date;
        const end = d.end_date ? (d.end_time ? `${d.end_date}T${d.end_time}` : d.end_date) : undefined;
        out.push({ text: readableDate(start, end), mention: { type: "date", start, ...(end ? { end } : {}) } });
      } else if (ref && resolve) {
        const id = dashId(String(ref[1]));
        const name = resolve(ref[1]);
        if (ref[0] === "p") {
          out.push({ text: name || "Untitled", mention: { type: "page", id }, ...(origin ? { href: `${origin}/${id.replace(/-/g, "")}` } : {}) });
        } else if (name) {
          out.push({ text: name, mention: { type: "user", id, name } });
        }
      }
      continue;
    }
    if (text === "⁍") continue; // equation marker
    const span: IRInline = { text };
    for (const f of fmts) {
      switch (f[0]) {
        case "b": span.bold = true; break;
        case "i": span.italic = true; break;
        case "c": span.code = true; break;
        case "s": span.strikethrough = true; break;
        case "_": span.underline = true; break;
        case "a": span.href = f[1]; break;
        case "h": span.color = f[1]; break;
      }
    }
    if (span.text) out.push(span);
  }
  return out;
}

const SITE = "https://www.notion.so/";

// --- Notion collection (database) value extraction -------------------------

// Notion collection property type -> IR property type.
const NOTION_PROP_TYPE: Record<string, IRPropertyType> = {
  title: "text", text: "text", rich_text: "text",
  select: "select", status: "select", multi_select: "multi_select",
  date: "date", created_time: "date", last_edited_time: "date",
  checkbox: "checkbox", number: "number",
  url: "url", email: "email", phone_number: "phone",
  person: "person", created_by: "person", last_edited_by: "person",
  relation: "relation", rollup: "rollup",
  file: "files", files: "files", formula: "text",
};

// URLs inside a Notion file/files property value (each file is a rich-text
// segment [name, [["a", url], ...]]).
function fileUrls(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const seg of raw) {
    const fmts = seg[1];
    if (Array.isArray(fmts)) for (const g of fmts) if (g[0] === "a" && g[1]) out.push(g[1]);
  }
  return out;
}

// plain text of a Notion rich-text value, skipping inline-ref / equation markers
function plainOf(raw: any): string {
  if (!Array.isArray(raw)) return "";
  return raw.map((seg: any) => (seg[0] === "‣" || seg[0] === "⁍") ? "" : (seg[0] ?? "")).join("").trim();
}
// page/user pointer ids inside a relation / person value
function pointerIds(raw: any): string[] {
  const ids: string[] = [];
  if (!Array.isArray(raw)) return ids;
  for (const seg of raw) {
    const fmts = seg[1];
    if (Array.isArray(fmts)) for (const g of fmts) if ((g[0] === "p" || g[0] === "u") && g[1]) ids.push(g[1]);
  }
  return ids;
}
// start (and optional end) of a Notion date value
function dateOf(raw: any): string | null {
  if (!Array.isArray(raw)) return null;
  for (const seg of raw) {
    const fmts = seg[1];
    if (Array.isArray(fmts)) for (const g of fmts) {
      if (g[0] === "d" && g[1]) {
        const d = g[1];
        return d.end_date ? `${d.start_date} → ${d.end_date}` : (d.start_date ?? null);
      }
    }
  }
  return null;
}
function parseNotionValue(notionType: string, raw: any, resolve: (id: string) => string | null): IRCell {
  const ir = NOTION_PROP_TYPE[notionType] ?? "text";
  switch (ir) {
    case "multi_select": return plainOf(raw).split(",").map((s) => s.trim()).filter(Boolean);
    case "select": { const v = plainOf(raw); return v || null; }
    case "checkbox": return plainOf(raw) === "Yes";
    case "number": { const v = plainOf(raw); return v === "" ? null : (Number(v) || null); }
    case "date": return dateOf(raw);
    case "relation": case "person": {
      const names = pointerIds(raw).map((id) => resolve(id) ?? id.replace(/-/g, "").slice(0, 8));
      return names.length ? names.join(", ") : null;
    }
    default: { const v = plainOf(raw); return v || null; }
  }
}

const NOTION_VIEW_TYPE: Record<string, IRDatabaseViewType> = {
  table: "grid", gallery: "gallery", board: "board", list: "list", calendar: "calendar", timeline: "calendar",
};

// Notion's internal filter operators -> the neutral IR vocabulary.
const NOTION_FILTER_OP: Record<string, IRFilterOperator> = {
  string_is: "equals", string_is_not: "not_equals", string_contains: "contains", string_does_not_contain: "not_contains",
  string_starts_with: "starts_with", string_ends_with: "ends_with",
  is_empty: "is_empty", is_not_empty: "is_not_empty",
  number_equals: "equals", number_does_not_equal: "not_equals", number_greater_than: "greater_than", number_less_than: "less_than",
  number_greater_than_or_equal_to: "greater_or_equal", number_less_than_or_equal_to: "less_or_equal",
  enum_is: "is_any_of", enum_is_not: "is_none_of", enum_contains: "includes", enum_does_not_contain: "not_includes",
  date_is: "equals", date_is_before: "before", date_is_after: "after", date_is_on_or_before: "on_or_before", date_is_on_or_after: "on_or_after",
};

/** One Notion filter -> IR operator + value, or null when it has no faithful
 *  counterpart (relative dates, relation / person filters, nested groups). */
export function mapNotionFilter(operator: string, value: any, propType?: string): { operator: IRFilterOperator; value?: IRFilter["value"] } | null {
  if (operator === "checkbox_is" || operator === "checkbox_is_not") {
    const v = value?.value ?? value;
    const checked = (v === true || v === "Yes" || v === "true") !== (operator === "checkbox_is_not");
    return { operator: checked ? "is_checked" : "is_unchecked" };
  }
  const op = NOTION_FILTER_OP[operator];
  if (!op) return null;
  if (op === "is_empty" || op === "is_not_empty") return { operator: op };
  if (value && typeof value === "object" && value.type && value.type !== "exact") return null; // relative / dynamic
  const raw = value && typeof value === "object" && "value" in value ? value.value : value;
  if (raw === undefined || raw === null) return null;
  if (op === "is_any_of" || op === "is_none_of" || op === "includes" || op === "not_includes") {
    return { operator: op, value: (Array.isArray(raw) ? raw : [raw]).map(String) };
  }
  if (typeof raw === "object") {
    // date value: {type:"date", start_date}; relative dates are skipped
    if (raw.start_date) return { operator: op, value: String(raw.start_date) };
    return null;
  }
  if (propType === "number") { const n = Number(raw); return Number.isFinite(n) ? { operator: op, value: n } : null; }
  return { operator: op, value: String(raw) };
}

export class NotionPublicSource implements SourceAdapter {
  readonly name = "notion-public";
  readonly origin: string;
  readonly pageId: string;

  constructor(pageOrUrl: string, origin?: string) {
    // accept a full notion.site URL or a bare id
    const m = /([0-9a-f]{32})(?:[?#]|$)/i.exec(pageOrUrl) || /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(pageOrUrl);
    this.pageId = dashId(m ? m[1] : pageOrUrl);
    if (origin) this.origin = origin.replace(/\/$/, "");
    else {
      const u = /^https?:\/\/[^/]+/i.exec(pageOrUrl);
      this.origin = u ? u[0] : "https://www.notion.so";
    }
  }

  private async loadChunk(pageId: string): Promise<Record<string, any>> {
    const res = await fetch(`${this.origin}/api/v3/loadPageChunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pageId, limit: 300, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false }),
    });
    if (!res.ok) throw new Error(`loadPageChunk -> ${res.status} (is the page published publicly?)`);
    const j: any = await res.json();
    return j.recordMap ?? {};
  }

  /** Query a Notion collection (database) view. Returns the ordered row-page ids,
   *  each row's block (properties + `content` for body detection), and the
   *  collection record (schema + name). Each row is itself a page. */
  private async queryCollection(collId: string, viewId: string, spaceId: string): Promise<{ rowIds: string[]; rowBlocks: Record<string, any>; collection: any }> {
    const loader = { reducers: { collection_group_results: { type: "results", limit: 1000 } }, sortSelector: [], searchQuery: "", userTimeZone: "UTC" };
    const res = await fetch(`${this.origin}/api/v3/queryCollection?src=initial_load`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: { type: "collection", id: collId, spaceId }, collection: { id: collId, spaceId }, collectionView: { id: viewId, spaceId }, loader }),
    });
    if (!res.ok) return { rowIds: [], rowBlocks: {}, collection: null };
    const j: any = await res.json();
    const rm = j?.recordMap ?? {};
    const ids = j?.result?.reducerResults?.collection_group_results?.blockIds;
    const rowBlocks: Record<string, any> = {};
    for (const [bid, rec] of Object.entries(rm.block ?? {}) as [string, any][]) {
      const b = rec?.value?.value ?? rec?.value;
      if (b) rowBlocks[bid] = b;
    }
    const cRec = (rm.collection ?? {})[collId];
    const collection = cRec?.value?.value ?? cRec?.value ?? null;
    return { rowIds: Array.isArray(ids) ? ids : [], rowBlocks, collection };
  }

  /** Make a Notion image ref fetchable. Signed S3 URLs 403 on direct fetch, so
   *  route them through Notion's public image proxy (downloadable for a
   *  published page); a notion-relative path (built-in covers/icons) resolves
   *  against www.notion.so; anything else is already a usable URL. */
  private imageUrl(raw: string, blockId: string): string {
    if (/^https?:\/\//i.test(raw)) {
      // Already a Notion image-proxy URL (common for body images): re-point it
      // at THIS published site's host, which serves the proxy without auth.
      const px = raw.indexOf("/image/");
      if (px >= 0) return `${this.origin}${raw.slice(px)}`;
      // A raw signed S3 URL: wrap it in this site's proxy so it is fetchable.
      return /amazonaws\.com|prod-files-secure/i.test(raw)
        ? `${this.origin}/image/${encodeURIComponent(raw)}?table=block&id=${blockId}&cache=v2`
        : raw;
    }
    // Newer uploads are stored as "attachment:<id>:<name>": only the proxy serves them.
    if (raw.startsWith("attachment:")) return `${this.origin}/image/${encodeURIComponent(raw)}?table=block&id=${blockId}&cache=v2`;
    return raw.startsWith("/") ? `https://www.notion.so${raw}` : raw;
  }

  /** Synced source block id -> page where its content was first kept. Lives
   *  on the source so repeats across pages of one migration collapse. */
  private synced = new Map<string, { pageId?: string; pageUrl?: string }>();

  private collectionToIR(coll: any, rowIds: string[], rowBlocks: Record<string, any>, fallbackName: string, resolve: (id: string) => string | null): IRDatabase {
    const schema = coll?.schema ?? {};
    const name = Array.isArray(coll?.name) ? coll.name.map((s: any) => s[0]).join("") : fallbackName;
    const props: IRProperty[] = [];
    const meta: { pid: string; name: string; notionType: string; isTitle: boolean }[] = [];
    for (const [pid, defAny] of Object.entries(schema) as [string, any][]) {
      const def = defAny;
      const irType = NOTION_PROP_TYPE[def.type] ?? "text";
      const isTitle = def.type === "title";
      const prop: IRProperty = { name: def.name || pid, type: irType, isTitle };
      if ((irType === "select" || irType === "multi_select") && Array.isArray(def.options)) {
        prop.options = def.options.map((o: any) => ({ name: o.value, color: o.color }));
        // Status: order options group by group (To-do / In progress / Complete).
        if (def.type === "status" && Array.isArray(def.groups) && def.groups.length) {
          const byId = new Map<string, any>(def.options.map((o: any) => [o.id, o]));
          const ordered: { name: string; color?: string; group?: string }[] = [];
          const used = new Set<string>();
          for (const g of def.groups) for (const oid of g.optionIds ?? g.option_ids ?? []) {
            const o = byId.get(oid); if (!o || used.has(oid)) continue;
            used.add(oid); ordered.push({ name: o.value, color: o.color, group: g.name ?? g.value });
          }
          for (const o of def.options) if (!used.has(o.id)) ordered.push({ name: o.value, color: o.color });
          prop.options = ordered;
        }
      }
      if (def.type !== "title" && NOTION_PROP_TYPE[def.type] && def.type !== irType) prop.sourceType = def.type;
      if (def.type === "formula" || def.type === "rollup") prop.computed = def.type;
      if (def.type === "relation" && def.collection_id) prop.relationDbSourceId = dashId(def.collection_id);
      props.push(prop);
      meta.push({ pid, name: prop.name, notionType: def.type, isTitle });
    }
    const titleMeta = meta.find((m) => m.isTitle);
    const rows = rowIds.map((rid) => {
      const rb = rowBlocks[rid] ?? {};
      const rprops = rb.properties ?? {};
      const title = plainOf(rprops[titleMeta?.pid ?? "title"]) || "Untitled";
      const cells: Record<string, IRCell> = {};
      const relations: Record<string, string[]> = {};
      const people: Record<string, { name: string; id?: string }[]> = {};
      for (const m of meta) {
        if (m.isTitle) continue;
        if (m.notionType === "file" || m.notionType === "files") {
          const urls = fileUrls(rprops[m.pid]).map((u) => this.imageUrl(u, rid));
          cells[m.name] = urls.length ? urls : null;
        } else {
          cells[m.name] = parseNotionValue(m.notionType, rprops[m.pid], resolve);
        }
        if (m.notionType === "relation") {
          const ids = pointerIds(rprops[m.pid]).map(dashId);
          if (ids.length) relations[m.name] = ids;
        }
        if (m.notionType === "person" || m.notionType === "created_by" || m.notionType === "last_edited_by") {
          const ids = pointerIds(rprops[m.pid]);
          if (ids.length) people[m.name] = ids.map((id) => ({ name: resolve(id) ?? id.replace(/-/g, "").slice(0, 8), id }));
        }
      }
      // Card/page cover for this row (galleries). Signed S3 covers are routed
      // through Notion's image proxy so they can be re-hosted into Drime.
      const rawCover = rb.format?.page_cover;
      const cover = (typeof rawCover === "string" && rawCover) ? this.imageUrl(rawCover, rid) : undefined;
      const hasBody = Array.isArray(rb.content) && rb.content.length > 0;
      return {
        title, cells, cover, sourceId: rid, ...(hasBody ? { hasBody: true } : {}),
        ...(Object.keys(relations).length ? { relations } : {}),
        ...(Object.keys(people).length ? { people } : {}),
        ...(typeof rb.last_edited_time === "number" ? { editedAt: new Date(rb.last_edited_time).toISOString() } : {}),
      };
    });
    return { title: name || fallbackName, properties: props, rows };
  }

  /** Notion collection_view records -> IR views (type, filters, sorts,
   *  grouping, hidden / ordered columns). Property ids resolve through the
   *  collection schema; anything unmappable is skipped. */
  viewsToIR(viewRecs: any[], schema: Record<string, any>): IRView[] {
    const nameOf = (pid: string): string | undefined => schema[pid]?.name ?? (pid === "title" ? schema.title?.name : undefined);
    const out: IRView[] = [];
    for (const v of viewRecs) {
      if (!v?.type) continue;
      const type = NOTION_VIEW_TYPE[v.type] ?? "grid";
      const view: IRView = { name: v.name || v.type, type };
      const fmt = v.format ?? {};
      const q = v.query2 ?? v.query ?? {};
      // filters: the view's saved filter tree (top level) + its filter bar
      const filters: IRFilter[] = [];
      const pushFilter = (property: string, f: any) => {
        const name = nameOf(property); if (!name || !f?.operator) return;
        const mapped = mapNotionFilter(f.operator, f.value, schema[property]?.type);
        if (mapped) filters.push({ property: name, ...mapped });
      };
      for (const f of q.filter?.filters ?? []) if (f?.property) pushFilter(f.property, f.filter);
      for (const pf of fmt.property_filters ?? []) { const f = pf?.filter; if (f?.property) pushFilter(f.property, f.filter); }
      if (filters.length) { view.filters = filters; view.filterMatch = q.filter?.operator === "or" ? "or" : "and"; }
      const sorts = (q.sort ?? []).flatMap((s: any) => { const n = nameOf(s.property); return n ? [{ property: n, direction: s.direction === "descending" ? "desc" as const : "asc" as const }] : []; });
      if (sorts.length) view.sorts = sorts;
      const groupPid = q.group_by ?? fmt.board_columns_by?.property ?? fmt.collection_group_by?.property ?? fmt.board_columns?.[0]?.property;
      if (groupPid && nameOf(groupPid)) view.groupBy = nameOf(groupPid);
      const list: any[] = fmt[`${v.type}_properties`] ?? fmt.table_properties ?? [];
      if (Array.isArray(list) && list.length) {
        const order = list.map((p) => nameOf(p.property)).filter((x): x is string => !!x);
        if (order.length) view.order = order;
        const hidden = list.filter((p) => p.visible === false).map((p) => nameOf(p.property)).filter((x): x is string => !!x);
        if (hidden.length) view.hidden = hidden;
      }
      out.push(view);
    }
    return out;
  }

  /** Fetch any page on this origin by id and convert its recordMap to an IRPage.
   *  Sub-pages are emitted as `child_page` blocks carrying their source id, so a
   *  migrator can recurse and preserve the tree. */
  async getPageById(pageId: string): Promise<IRPage> {
    const id = dashId(pageId);
    const rm = await this.loadChunk(id);
    const blockMap = rm.block ?? {};
    const collMap = rm.collection ?? {};
    const get = (bid: string) => { const v = blockMap[bid]?.value; return v?.value ?? v; };
    const collName = (cid: string) => {
      const c = collMap[cid]?.value; const n = (c?.value ?? c)?.name;
      return Array.isArray(n) ? n.map((s: any) => s[0]).join("") : "Database";
    };

    // (resolve is defined below; titleText is only invoked later, during convert)
    const titleText = (b: any): IRInline[] => parseRich(b?.properties?.title, resolve, this.origin);

    // Pre-query every collection (database) view in this chunk. Each query gives
    // the rows (as database records) + which rows have a body (so they also nest
    // as pages). collId -> query result.
    const collPointer = (b: any): { collId?: string; viewId?: string; spaceId?: string } => ({
      collId: b?.collection_id ?? b?.format?.collection_pointer?.id,
      viewId: Array.isArray(b?.view_ids) ? b.view_ids[0] : undefined,
      spaceId: b?.space_id ?? b?.format?.collection_pointer?.spaceId,
    });
    const viewMap = rm.collection_view ?? {};
    const NOTION_VIEW: Record<string, "grid" | "gallery" | "board" | "list" | "calendar"> = {
      table: "grid", gallery: "gallery", board: "board", list: "list", calendar: "calendar", timeline: "calendar",
    };
    const qrByColl = new Map<string, { rowIds: string[]; rowBlocks: Record<string, any>; collection: any }>();
    const viewTypeByColl = new Map<string, "grid" | "gallery" | "board" | "list" | "calendar">();
    const viewRecsByColl = new Map<string, any[]>();
    for (const rec of Object.values(blockMap) as any[]) {
      const b = rec?.value?.value ?? rec?.value;
      if (!b || (b.type !== "collection_view" && b.type !== "collection_view_page")) continue;
      const { collId, viewId, spaceId } = collPointer(b);
      if (collId && viewId && spaceId && !qrByColl.has(collId)) {
        qrByColl.set(collId, await this.queryCollection(collId, viewId, spaceId));
        const vrec = viewMap[viewId]?.value?.value ?? viewMap[viewId]?.value;
        if (vrec?.type) viewTypeByColl.set(collId, NOTION_VIEW[vrec.type] ?? "grid");
        const recs = (Array.isArray(b.view_ids) ? b.view_ids : []).map((vid: string) => viewMap[vid]?.value?.value ?? viewMap[vid]?.value).filter(Boolean);
        if (recs.length) viewRecsByColl.set(collId, recs);
      }
    }
    // Resolve a related page id -> its title, using any rows we have loaded.
    const resolve = (rid: string): string | null => {
      const d = dashId(rid);
      const b = get(d); if (b) { const t = parseRich(b.properties?.title).map((i) => i.text).join(""); if (t) return t; }
      for (const qr of qrByColl.values()) { const rb = qr.rowBlocks[d] ?? qr.rowBlocks[rid]; if (rb) { const t = plainOf(rb.properties?.title); if (t) return t; } }
      return null;
    };
    // Build an IRDatabase for a collection. Rows that have their own page body
    // are flagged (hasBody + sourceId); the migrator fetches those bodies and
    // writes them as each row's page (row-note), not as separate pages.
    const dbFor = (collId?: string, fallback?: string): IRDatabase | undefined => {
      if (!collId) return undefined;
      const qr = qrByColl.get(collId); if (!qr) return undefined;
      const db = this.collectionToIR(qr.collection, qr.rowIds, qr.rowBlocks, fallback ?? "Database", resolve);
      db.viewType = viewTypeByColl.get(collId) ?? "grid";
      db.sourceId = dashId(collId);
      const recs = viewRecsByColl.get(collId);
      if (recs?.length) {
        const views = this.viewsToIR(recs, qr.collection?.schema ?? {});
        if (views.length) db.views = views;
      }
      return db;
    };

    const convert = (bid: string): IRBlock[] => {
      const b = get(bid);
      if (!b || !b.type) return [];
      const kids = (b.content ?? []) as string[];
      const recurseKids = (): IRBlock[] => kids.flatMap(convert);
      switch (b.type) {
        case "text": return [{ type: "paragraph", text: titleText(b) }];
        case "header": return [{ type: "heading", level: 1, text: titleText(b) }];
        case "sub_header": return [{ type: "heading", level: 2, text: titleText(b) }];
        case "sub_sub_header": return [{ type: "heading", level: 3, text: titleText(b) }];
        case "bulleted_list": return [{ type: "bulleted_list_item", text: titleText(b), ...(kids.length ? { children: recurseKids() } : {}) }];
        case "numbered_list": return [{ type: "numbered_list_item", text: titleText(b), ...(kids.length ? { children: recurseKids() } : {}) }];
        case "to_do": return [{ type: "to_do", checked: b.properties?.checked?.[0]?.[0] === "Yes", text: titleText(b) }];
        case "toggle": return [{ type: "toggle", text: titleText(b), ...(kids.length ? { children: recurseKids() } : {}) }];
        case "quote": return [{ type: "quote", text: titleText(b) }];
        case "callout": {
          const ic = b.format?.page_icon;
          const emoji = (typeof ic === "string" && !/^https?:\/\//i.test(ic) && Array.from(ic).length <= 4) ? ic : undefined;
          return [{ type: "callout", ...(emoji ? { emoji } : {}), text: titleText(b), ...(kids.length ? { children: recurseKids() } : {}) }];
        }
        case "code": return [{ type: "code", language: (b.properties?.language?.[0]?.[0] ?? "text").toLowerCase(), text: titleText(b) }];
        case "divider": return [{ type: "divider" }];
        case "image": {
          const src = b.format?.display_source ?? b.properties?.source?.[0]?.[0];
          return [{ type: "image", url: src ? this.imageUrl(src, bid) : undefined, caption: (b.properties?.caption ?? []).map((s: any) => s[0]).join("") }];
        }
        case "table": {
          // Notion simple table: children are table_row blocks; each row's cells
          // are keyed by the column ids in table_block_column_order.
          const order: string[] = b.format?.table_block_column_order ?? [];
          const tableRows: IRInline[][][] = kids.map((rid) => {
            const rb = get(rid);
            const cols = order.length ? order : Object.keys(rb?.properties ?? {});
            return cols.map((colId) => parseRich(rb?.properties?.[colId], resolve, this.origin));
          });
          return tableRows.length ? [{ type: "table", tableRows }] : [];
        }
        case "table_row": return []; // consumed by its parent table
        case "equation": {
          const latex = (b.properties?.title ?? []).map((s: any) => s?.[0] ?? "").join("");
          return latex ? [{ type: "equation", latex }] : [];
        }
        case "bookmark": {
          const url = b.properties?.link?.[0]?.[0];
          if (!url) return [];
          const cap = titleText(b);
          return [{ type: "bookmark", url, ...(cap.length ? { text: cap } : {}) }];
        }
        case "video": case "audio": case "pdf": case "file": {
          // Uploaded attachments and direct file links -> a real file block
          // (re-hosted by the target); hosted web players stay link cards.
          const raw: string | undefined = b.format?.display_source ?? b.properties?.source?.[0]?.[0] ?? b.properties?.link?.[0]?.[0];
          if (!raw) return [];
          const cap = (b.properties?.caption ?? []).length ? parseRich(b.properties.caption, resolve, this.origin) : [];
          const hosted = raw.startsWith("attachment:") || /amazonaws\.com|prod-files-secure|secure\.notion-static\.com|file\.notion\.so/i.test(raw);
          if (hosted || isDirectFileUrl(raw)) {
            const rawName = b.properties?.title?.[0]?.[0] ?? (raw.startsWith("attachment:") ? raw.split(":").slice(2).join(":") : fileNameOf(raw));
            const kind: IRFileKind = b.type === "pdf" || /\.pdf$/i.test(String(rawName)) ? "pdf" : (b.type as IRFileKind);
            return [{ type: "file", fileKind: kind, url: this.imageUrl(raw, bid), name: String(rawName || "file"), ...(cap.length ? { text: cap } : {}) }];
          }
          return [{ type: "bookmark", url: this.imageUrl(raw, bid), ...(cap.length ? { text: cap } : {}) }];
        }
        case "transclusion_container": {
          // Synced block original: content kept at its first occurrence.
          const sid = dashId(b.id ?? bid);
          const first = this.synced.get(sid);
          if (first) return [syncedPointer(first)];
          this.synced.set(sid, { pageId: id, pageUrl: `${this.origin}/${id.replace(/-/g, "")}` });
          return recurseKids();
        }
        case "transclusion_reference": {
          const ptr = b.format?.transclusion_reference_pointer?.id;
          const sid = ptr ? dashId(ptr) : undefined;
          const first = sid ? this.synced.get(sid) : undefined;
          if (first) return [syncedPointer(first)];
          const orig = sid ? get(sid) : undefined;
          if (sid && orig) {
            this.synced.set(sid, { pageId: id, pageUrl: `${this.origin}/${id.replace(/-/g, "")}` });
            return ((orig.content ?? []) as string[]).flatMap(convert);
          }
          return [syncedPointer({})];
        }
        case "embed": case "figma": case "tweet": case "gist": case "codepen": case "maps": case "drive": {
          // Web embeds and uploaded media -> a link card preserving the URL.
          const raw = b.format?.display_source ?? b.properties?.source?.[0]?.[0] ?? b.properties?.link?.[0]?.[0];
          if (!raw) return [];
          const cap = titleText(b);
          return [{ type: "bookmark", url: this.imageUrl(raw, bid), ...(cap.length ? { text: cap } : {}) }];
        }
        case "column_list": return [{ type: "column_list", children: recurseKids() }];
        case "column": {
          const w = b.format?.column_ratio;
          return [{ type: "column", ...(typeof w === "number" ? { width: w } : {}), children: recurseKids() }];
        }
        case "page":
        case "collection_view_page":
        case "alias": {
          // A nested page. Resolve the real target id (aliases point elsewhere).
          const childId: string = b.type === "alias"
            ? (b.format?.alias_pointer?.id ?? b.id ?? bid)
            : (b.id ?? bid);
          const title = titleText(b);
          const label = title.length ? title : [{ text: "Untitled page" } as IRInline];
          return [{ type: "child_page", sourceId: childId, text: label }];
        }
        case "collection_view": {
          const cid = (b.collection_id ?? (b.format?.collection_pointer?.id)) as string;
          const name = cid ? collName(cid) : "Database";
          const db = dbFor(cid, name);
          if (!db) return [{ type: "callout", emoji: "📊", text: [{ text: `Database: ${name}` }] }];
          // Inline database -> a real target DB (row bodies hydrated by the migrator).
          return [{ type: "child_database", database: db } as IRBlock];
        }
        default:
          return titleText(b).length ? [{ type: "paragraph", text: titleText(b) }] : [];
      }
    };

    const root = get(id);
    const rootCid = root?.collection_id ?? root?.format?.collection_pointer?.id;
    let title = parseRich(root?.properties?.title).map((i) => i.text).join("");
    if (!title && (root?.type === "collection_view_page" || root?.type === "collection_view")) {
      // A database page's title lives on the collection, not the block.
      if (rootCid) title = collName(rootCid);
    }
    if (!title) title = "Imported from Notion";
    const blocks = ((root?.content ?? []) as string[]).flatMap(convert);
    // If this page IS a database (collection_view_page), it becomes a target
    // note hosting a real database; row bodies are hydrated by the migrator.
    let database: IRDatabase | undefined;
    if ((root?.type === "collection_view_page" || root?.type === "collection_view") && rootCid) {
      database = dbFor(rootCid, title);
    }
    const rawCover = root?.format?.page_cover;
    const cover = (typeof rawCover === "string" && rawCover) ? this.imageUrl(rawCover, id) : undefined;
    // A page icon is either an emoji (kept verbatim) or an image ref (made into
    // a fetchable URL, so the Drime adapter re-hosts it and stores {url}).
    const pageIcon = root?.format?.page_icon;
    let icon: string | undefined;
    if (typeof pageIcon === "string" && pageIcon) {
      icon = (/^https?:\/\//i.test(pageIcon) || pageIcon.startsWith("/"))
        ? this.imageUrl(pageIcon, id)
        : pageIcon;
    }
    // No page-level editedAt: Notion's last_edited_time is minute-granular, so
    // the sync planner's content-hash fallback is the safer change signal.
    return { title, blocks, database, icon, cover, sourceId: id, sourceUrl: `${this.origin}/${id.replace(/-/g, "")}` };
  }

  async getPage(_id?: string): Promise<IRPage> {
    return this.getPageById(this.pageId);
  }
}
