/**
 * Canonical Intermediate Representation (IR).
 *
 * A neutral page/block model that sits between source and target adapters.
 * Every adapter speaks IR, so N sources x M targets need only N+M mappers,
 * not NxM. Modeled as a Notion-superset because Notion is the richest source,
 * but it is vendor-neutral.
 */

export type IRInlineStyle = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  code?: boolean;
  color?: string; // e.g. "red", "blue_background"
};

/** An inline mention. `text` on the span holds the readable form (page title,
 *  person name, formatted date); `href` (when set) links to the referenced page.
 *  Page/database mentions carry the SOURCE id so a migrator can re-point the
 *  link at the migrated target page through the ID map. */
export type IRMention =
  | { type: "page" | "database"; id: string }
  | { type: "user"; id?: string; name?: string; email?: string }
  | { type: "date"; start: string; end?: string };

export type IRInline = IRInlineStyle & {
  text: string;
  href?: string; // when set, this span is a link
  mention?: IRMention;
};

export type IRBlockType =
  | "heading"
  | "paragraph"
  | "bulleted_list_item"
  | "numbered_list_item"
  | "to_do"
  | "toggle"
  | "quote"
  | "code"
  | "divider"
  | "image"
  | "callout"
  | "table"             // a simple (non-database) table
  | "equation"          // a LaTeX math block
  | "bookmark"          // a link card (also used for embeds / video / file links)
  | "column_list"       // a row of side-by-side columns
  | "column"            // one column within a column_list
  | "child_page"        // a nested page (migrates recursively)
  | "child_database"    // an inline database (migrates as a real target database)
  | "file";             // an attached file / pdf / video / audio (url + name; caption in `text`)

export type IRFileKind = "file" | "pdf" | "video" | "audio";

export type IRBlock = {
  type: IRBlockType;
  text?: IRInline[];
  level?: number;       // heading: 1..3
  checked?: boolean;    // to_do
  language?: string;    // code
  url?: string;         // image / bookmark href
  caption?: string;     // image
  emoji?: string;       // callout icon (unicode emoji)
  latex?: string;       // equation (math)
  tableRows?: IRInline[][][]; // table: rows -> cells -> inline runs
  width?: number;       // column: relative width/ratio
  children?: IRBlock[]; // nested blocks (toggle, list nesting, columns, etc.)
  // child_page: id of the sub-page in the source system, and (once migrated)
  // the id of the created page in the target system. The target renders a
  // native nested-page block when targetId is set, else a link.
  sourceId?: string;    // child_page: source page id
  targetId?: string;    // child_page: created target page id (resolved during migration)
  // child_database: the database to create inline; target ids resolved during migration.
  database?: IRDatabase;
  targetDbId?: string;
  targetViewId?: string;
  // file: what kind of attachment it is and its display name. The url is
  // re-hosted on the target (Notion-hosted file urls expire).
  fileKind?: IRFileKind;
  name?: string;
};

export type IRPage = {
  title: string;
  icon?: string;        // emoji or url
  cover?: string;       // cover image url
  blocks: IRBlock[];
  sourceId?: string;    // original id in the source system
  sourceUrl?: string;
  editedAt?: string;    // source last-edited time (ISO), for incremental sync
  // Set when the page IS a database page (Notion collection_view_page): the page
  // becomes a target note hosting this database. `blocks` then holds any extra
  // body (description, child_page rows that have their own content).
  database?: IRDatabase;
};

// --- Databases ---------------------------------------------------------------

export type IRPropertyType =
  | "text"
  | "number"
  | "select"
  | "multi_select"
  | "date"
  | "checkbox"
  | "url"
  | "email"
  | "phone"
  | "files"
  | "person"
  | "relation"
  | "rollup";

/** `group` is set for Notion status options (e.g. "To-do" / "In progress" /
 *  "Complete"); options are ordered group by group. */
export type IROption = { name: string; color?: string; group?: string };

export type IRProperty = {
  name: string;
  type: IRPropertyType;
  isTitle?: boolean;
  options?: IROption[]; // select / multi_select
  /** The source system's own type when it differs from `type` (e.g. "status",
   *  "formula", "rollup", "created_time"). Informational. */
  sourceType?: string;
  /** Set for formula / rollup columns: cells hold the computed value as a
   *  snapshot (text or number), not a live formula. */
  computed?: "formula" | "rollup";
  /** relation: the source id of the database the relation points at. */
  relationDbSourceId?: string;
  description?: string;
};

// Row cell values are keyed by property *name* (neutral). A value is:
//  text/url/email/phone -> string
//  number               -> number
//  checkbox             -> boolean
//  select               -> string (option name)
//  multi_select         -> string[] (option names)
//  date                 -> string (ISO)
export type IRCell = string | number | boolean | string[] | null;

export type IRRow = {
  title: string;
  cells: Record<string, IRCell>; // keyed by property name (excluding the title prop)
  cover?: string;                // page/card cover image url (galleries)
  body?: IRBlock[];              // the row's own page body (Notion rows are pages)
  sourceId?: string;             // the row's page id in the source system
  hasBody?: boolean;             // source says the row page has content (body not yet fetched)
  /** relation cells as SOURCE row ids, keyed by property name (the matching
   *  `cells` entry keeps the readable titles). Resolved to target rows once
   *  every database of a migration exists. */
  relations?: Record<string, string[]>;
  /** person cells with whatever identity the source exposes, keyed by
   *  property name (`cells` keeps the names joined as text). */
  people?: Record<string, { name: string; email?: string; id?: string }[]>;
  editedAt?: string;
};

export type IRDatabaseViewType = "grid" | "gallery" | "board" | "list" | "calendar";

/** View filter operators use a neutral vocabulary (also Drime's). */
export type IRFilterOperator =
  | "equals" | "not_equals" | "contains" | "not_contains" | "starts_with" | "ends_with"
  | "is_empty" | "is_not_empty" | "greater_than" | "less_than" | "greater_or_equal" | "less_or_equal"
  | "is_any_of" | "is_none_of" | "includes" | "not_includes"
  | "before" | "after" | "on_or_before" | "on_or_after" | "is_checked" | "is_unchecked";

export type IRFilter = { property: string; operator: IRFilterOperator; value?: string | number | boolean | string[] };

export type IRView = {
  name: string;
  type: IRDatabaseViewType;
  filters?: IRFilter[];
  filterMatch?: "and" | "or";
  sorts?: { property: string; direction: "asc" | "desc" }[];
  groupBy?: string;     // property name (board columns / grouping)
  hidden?: string[];    // property names hidden in this view
  order?: string[];     // property names in display order
};

export type IRDatabase = {
  title: string;
  icon?: string;
  properties: IRProperty[];
  rows: IRRow[];
  viewType?: IRDatabaseViewType; // how the primary view should render (default grid)
  /** Every view of the source database, primary first. The Notion official
   *  API does not expose views, so only the public scrape (and Drime) fill it. */
  views?: IRView[];
  sourceId?: string;
  sourceUrl?: string;
};

/** Fill in `body` for rows the source flagged as having content but did not
 *  fetch (e.g. the public scraper, which lists rows without their bodies).
 *  `fetchPage` loads one row page by its source id. Failures leave that row
 *  bodyless; returns how many bodies were attached. */
export async function hydrateRowBodies(
  db: IRDatabase,
  fetchPage: (sourceId: string) => Promise<IRPage>,
  opts: { pause?: () => Promise<void>; onRow?: (row: IRRow, ok: boolean) => void; isCancelled?: () => boolean } = {},
): Promise<number> {
  let n = 0;
  for (const row of db.rows) {
    if (opts.isCancelled?.()) throw new Error("cancelled");
    if (row.body?.length || !row.hasBody || !row.sourceId) continue;
    try {
      if (opts.pause) await opts.pause();
      const p = await fetchPage(row.sourceId);
      if (p.blocks.length) { row.body = p.blocks; n++; }
      opts.onRow?.(row, true);
    } catch {
      opts.onRow?.(row, false);
    }
  }
  return n;
}

/** Notion page/database id from a URL (notion.so, *.notion.site, ?p=) or a
 *  bare 32-hex / dashed id, returned dashed. Throws if none is found. */
export function notionIdFrom(s: string): string {
  const q = /[?&]p=([0-9a-f]{32})/i.exec(s);
  const m = q ?? /([0-9a-f]{32})(?:[?#/]|$)/i.exec(s) ?? /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  if (!m) throw new Error(`not a Notion page id or URL: ${s}`);
  const h = m[1].replace(/-/g, "");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Normalize a title for matching rows across systems. */
export function normTitle(s: string): string {
  return (s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2024-01-02" -> "Jan 2, 2024"; "2024-01-02T09:30:00Z" -> "Jan 2, 2024 09:30".
 *  Reads the wall-clock parts literally (no timezone shifting); a range joins
 *  with " → ". Anything unparseable is returned unchanged. */
export function readableDate(start: string, end?: string): string {
  const one = (s: string): string => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s ?? "");
    if (!m) return s ?? "";
    const d = `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[1]}`;
    return m[4] ? `${d} ${m[4]}:${m[5]}` : d;
  };
  return end ? `${one(start)} → ${one(end)}` : one(start);
}

export function plainText(inline: IRInline[] | undefined): string {
  if (!inline) return "";
  return inline.map((i) => i.text).join("");
}

export function pagePlainText(page: IRPage): string {
  const out: string[] = [];
  const walk = (blocks: IRBlock[]) => {
    for (const b of blocks) {
      const t = plainText(b.text);
      if (t) out.push(t);
      if (b.children) walk(b.children);
    }
  };
  walk(page.blocks);
  return out.join("\n");
}
