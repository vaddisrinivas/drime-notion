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

export type IRInline = IRInlineStyle & {
  text: string;
  href?: string; // when set, this span is a link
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
  | "child_database";   // an inline database (migrates as a real target database)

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
};

export type IRPage = {
  title: string;
  icon?: string;        // emoji or url
  cover?: string;       // cover image url
  blocks: IRBlock[];
  sourceId?: string;    // original id in the source system
  sourceUrl?: string;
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

export type IROption = { name: string; color?: string };

export type IRProperty = {
  name: string;
  type: IRPropertyType;
  isTitle?: boolean;
  options?: IROption[]; // select / multi_select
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
};

export type IRDatabaseViewType = "grid" | "gallery" | "board" | "list" | "calendar";

export type IRDatabase = {
  title: string;
  icon?: string;
  properties: IRProperty[];
  rows: IRRow[];
  viewType?: IRDatabaseViewType; // how the primary view should render (default grid)
  sourceId?: string;
  sourceUrl?: string;
};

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
