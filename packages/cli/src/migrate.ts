import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  pagePlainText, pageToBlockNote, buildDatabaseOnNote, inlineDatabaseBlock, hydrateRowBodies,
  type IRBlock, type IRPage, type IRDatabase, type DrimeClient,
} from "../../core/src/index.ts";

/**
 * Any Notion source that can drive a recursive tree migration. Both the public
 * scraper (NotionPublicSource) and the official-API client (NotionSource)
 * satisfy it, so `migrate` works with a published URL OR a private workspace +
 * integration token with no other change.
 */
export interface TreeSource {
  getPageById(id: string): Promise<IRPage>;
  getDatabase?(id: string): Promise<IRDatabase>;
}

// A write can be rejected by the host's security filter (Cloudflare WAF) when a
// block's text matches a generic attack signature — e.g. a docker-compose or
// SQL snippet in a technical blog post. That is a false positive on the user's
// own content, but it is the host's control and we do not try to slip content
// past it. Instead we find the exact block(s) the host rejects, drop ONLY
// those (replaced by a visible notice linking to the original), and keep the
// rest of the page. Result: the whole page imports minus the flagged block,
// instead of losing the entire body.

function isWafError(e: any): boolean {
  return /\b403\b|WAF/i.test(String(e?.message ?? e));
}

// Plain text of BlockNote content. Used for the `plain_text` field of an
// isolated write: it must be derived from the kept blocks, or a flagged block's
// text would still ride along in plain_text and trip the same host filter.
// Re-host images sitting in the page body. Notion serves body images from
// expiring signed-S3 URLs (via its image proxy); copied verbatim they would
// 404 later. Walk the BlockNote content and replace each image block's url with
// a permanent Drime-hosted copy (stable external urls are left untouched).
export async function rehostBodyImages(drime: DrimeClient, blocks: any[], cache: Map<string, string>): Promise<void> {
  for (const b of blocks ?? []) {
    if (b?.type === "image" && typeof b?.props?.url === "string" && b.props.url) {
      const u = await drime.resolveImageUrl(b.props.url, cache);
      if (u) b.props.url = u;
    }
    if (Array.isArray(b?.children)) await rehostBodyImages(drime, b.children, cache);
  }
}

function blockNotePlain(blocks: any[]): string {
  const out: string[] = [];
  const walk = (bs: any[]) => {
    for (const b of bs ?? []) {
      for (const c of b?.content ?? []) {
        if (typeof c?.text === "string") out.push(c.text);
        else if (Array.isArray(c?.content)) for (const l of c.content) if (typeof l?.text === "string") out.push(l.text);
      }
      if (Array.isArray(b?.children)) walk(b.children);
    }
  };
  walk(blocks);
  return out.join("\n");
}

function skippedBlockNotice(sourceUrl: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    type: "callout",
    props: { backgroundColor: "default", textColor: "default", textAlignment: "left", emoji: "⚠️" },
    content: [
      { type: "text", text: "A block from the original couldn’t be imported automatically (the host’s security filter flagged its content). ", styles: {} },
      { type: "link", href: sourceUrl, content: [{ type: "text", text: "View the original", styles: {} }] },
    ],
    children: [],
  };
}

/** Find which top-level content blocks the host rejects, by bisection. A group
 *  that writes cleanly has no flagged block; a single block that is rejected is
 *  flagged. Probe writes go to the note itself (a rejected write changes
 *  nothing server-side; the caller finishes with the correct safe content). */
async function findFlaggedIndices(drime: DrimeClient, noteId: string, content: unknown[], title: string, pause: () => Promise<void> = async () => {}): Promise<Set<number>> {
  const flagged = new Set<number>();
  // A probe write that is rejected as WAF means "flagged"; one that is merely
  // rate-limited (429/503) is inconclusive, so wait and retry rather than
  // mistaking throttling for a clean (or flagged) result.
  const test = async (idxs: number[]): Promise<boolean> => {
    const sub = idxs.map((i) => content[i]);
    for (let attempt = 0; attempt < 6; attempt++) {
      await pause();
      try { await drime.writeContent(noteId, sub, title, "probe"); return true; }
      catch (e) {
        if (isWafError(e)) return false;
        if (/\b429\b|\b503\b/.test(String((e as any)?.message ?? e))) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error("probe write kept being rate-limited");
  };
  const bisect = async (idxs: number[]): Promise<void> => {
    if (idxs.length === 0 || await test(idxs)) return;
    if (idxs.length === 1) { flagged.add(idxs[0]); return; }
    const mid = Math.floor(idxs.length / 2);
    await bisect(idxs.slice(0, mid));
    await bisect(idxs.slice(mid));
  };
  await bisect(content.map((_, i) => i));
  return flagged;
}

/**
 * Recursive page-tree migration: Notion (public) -> Drime Pages.
 *
 * Brings the WHOLE tree, not just the top page:
 *  - every sub-page (recursively) is created as a Drime note linked by
 *    parent_id, with a native `subPage` block where the child link sat;
 *  - every Notion database becomes a real Drime database (schema + rows +
 *    property values), embedded as an inlineDatabase block;
 *  - database rows that have their own body content are ALSO nested as pages.
 *
 * Order per page: create the note shell first (so children parent to it),
 * record it in `seen` (cycle protection), build inline databases, recurse each
 * child page, then write the body with the resolved ids.
 */

export type MigrateOptions = {
  maxDepth?: number;      // default 8
  delayMs?: number;       // politeness between API calls; default 250 (+ jitter)
  log?: (line: string) => void;
  manifestPath?: string;  // persist progress here; a re-run skips done pages
  dryRun?: boolean;       // read the whole tree and report; write nothing
};

type ManifestEntry = { drimeId: string; title: string; done: boolean };
type Manifest = Record<string, ManifestEntry>; // keyed by source page id

export type MigrateFailure = { sourceId: string; drimeId: string; title: string; reason: string };

export type MigrateResult = {
  rootId: string;         // Drime note id of the root page
  rootUrl: string;
  pages: number;          // notes created
  databases: number;      // databases created
  rows: number;           // database rows created
  rowBodies: number;      // database rows that carry a page body
  blocksIsolated: number; // blocks the host filter rejected (dropped, page kept)
  failures: MigrateFailure[]; // pages whose body could not be written at all
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function collect(blocks: IRBlock[], type: string): IRBlock[] {
  const out: IRBlock[] = [];
  const walk = (bs: IRBlock[]) => {
    for (const b of bs) {
      if (b.type === type) out.push(b);
      if (b.children) walk(b.children);
    }
  };
  walk(blocks);
  return out;
}

export async function migrateTree(
  source: TreeSource,
  drime: DrimeClient,
  rootSourceId: string,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  const maxDepth = opts.maxDepth ?? 8;
  const delayMs = opts.delayMs ?? 250;
  const log = opts.log ?? (() => {});
  const pause = (): Promise<void> => sleep(delayMs + Math.random() * 150);
  const seen = new Map<string, string>(); // sourceId -> drime noteId (this run)
  const imageCache = new Map<string, string>(); // re-hosted image urls, de-duped
  const failures: MigrateFailure[] = [];
  let pages = 0, databases = 0, rows = 0, rowBodies = 0, blocksIsolated = 0;
  const dry = !!opts.dryRun;

  // Row pages are fetched from the same source; their bodies become row-notes.
  const hydrate = async (db: IRDatabase, depth: number) => {
    const n = await hydrateRowBodies(db, (id) => source.getPageById(id), { pause });
    const withBody = db.rows.filter((r) => r.body?.length).length;
    rowBodies += withBody;
    if (n) log(`${"  ".repeat(depth)}  ↳ ${n} row bodies fetched`);
  };
  const buildDb = async (noteId: string, db: IRDatabase, depth: number) => {
    await hydrate(db, depth);
    databases++; rows += db.rows.length;
    if (dry) return { dbId: `dry-db-${databases}`, viewId: "dry-view" };
    return buildDatabaseOnNote(drime, noteId, db);
  };

  // Resume/dedup manifest: survives across runs so a re-run skips pages already
  // finished and reuses the note of a page that was created but not completed
  // (no orphan duplicates). Written after every create and every completion.
  const manifestPath = opts.manifestPath;
  const manifest: Manifest = (() => {
    if (!manifestPath || dry) return {};
    try { return JSON.parse(readFileSync(manifestPath, "utf8")); } catch { return {}; }
  })();
  const persist = () => { if (manifestPath && !dry) { try { writeFileSync(manifestPath, JSON.stringify(manifest, null, 2)); } catch {} } };
  const resumedDone = Object.values(manifest).filter((m) => m.done).length;
  if (manifestPath && resumedDone) log(`↻ resuming: ${resumedDone} page(s) already done (from ${manifestPath})`);

  const go = async (sourceId: string, parentDrimeId: string | undefined, depth: number): Promise<string | undefined> => {
    const existing = seen.get(sourceId);
    if (existing) return existing; // already migrated (shared sub-page / cycle)

    let page: IRPage;
    try {
      page = await source.getPageById(sourceId);
    } catch (e: any) {
      log(`${"  ".repeat(depth)}⚠ skip ${sourceId}: ${e?.message ?? e}`);
      return undefined;
    }

    const title = page.title || "Untitled";
    const prior = manifest[sourceId];
    if (prior?.done) { seen.set(sourceId, prior.drimeId); return prior.drimeId; } // resume: skip finished page
    // Reuse a note from a prior incomplete attempt, else create a fresh one.
    let drimeId: string;
    if (prior?.drimeId) { drimeId = prior.drimeId; log(`${"  ".repeat(depth)}↻ reusing note for "${title}"`); }
    else if (dry) { drimeId = `dry-${sourceId}`; pages++; }
    else { const note = await drime.createNote(title, parentDrimeId); drimeId = note.id; pages++; }
    seen.set(sourceId, drimeId);
    manifest[sourceId] = { drimeId, title, done: false };
    persist();

    const dbLabel = page.database ? ` [db: ${page.database.rows.length} rows]` : "";
    log(`${"  ".repeat(depth)}• ${page.title || "Untitled"}${dbLabel}`);

    // Inline databases embedded in the body -> real Drime databases on this note.
    for (const cdb of collect(page.blocks, "child_database")) {
      // Public scrape embeds the DB inline (cdb.database already set); the
      // official API gives only the id, so fetch the schema+rows on demand.
      if (!cdb.database && cdb.sourceId && source.getDatabase) {
        try { cdb.database = await source.getDatabase(cdb.sourceId); }
        catch (e: any) { log(`${"  ".repeat(depth)}  ⚠ fetch db ${cdb.sourceId}: ${e?.message ?? e}`); }
      }
      if (!cdb.database) continue;
      await pause();
      try {
        const { dbId, viewId } = await buildDb(drimeId, cdb.database, depth);
        cdb.targetDbId = dbId; cdb.targetViewId = viewId;
      } catch (e: any) { log(`${"  ".repeat(depth)}  ⚠ inline db failed: ${e?.message ?? e}`); }
    }

    // Recurse sub-pages (within depth) and wire their created ids.
    const childBlocks = collect(page.blocks, "child_page");
    if (depth >= maxDepth) {
      if (childBlocks.length) log(`${"  ".repeat(depth)}  (max depth; ${childBlocks.length} sub-page(s) left as links)`);
    } else {
      for (const cb of childBlocks) {
        if (!cb.sourceId) continue;
        await pause();
        try {
          const childDrimeId = await go(cb.sourceId, drimeId, depth + 1);
          if (childDrimeId) cb.targetId = childDrimeId; // -> subPage block
        } catch (e: any) {
          log(`${"  ".repeat(depth)}  ⚠ sub-page failed (${cb.sourceId}): ${e?.message ?? e}`);
        }
      }
    }

    // Build the body. If this page IS a database, host it on this note and
    // embed it after any body blocks.
    const content = pageToBlockNote(page);
    if (!dry) await rehostBodyImages(drime, content, imageCache);
    if (page.database) {
      await pause();
      try {
        const { dbId, viewId } = await buildDb(drimeId, page.database, depth);
        content.push(inlineDatabaseBlock(dbId, viewId) as any);
      } catch (e: any) { log(`${"  ".repeat(depth)}  ⚠ db failed: ${e?.message ?? e}`); }
    }

    if (dry) return drimeId;
    await pause();
    const meta = { icon: page.icon, cover: page.cover };
    const srcUrl = page.sourceUrl ?? "";
    try {
      await drime.writeContent(drimeId, content, page.title || "Untitled", pagePlainText(page), meta);
      manifest[sourceId] = { drimeId, title, done: true }; persist();
    } catch (e: any) {
      if (!isWafError(e)) {
        const reason = String(e?.message ?? e);
        failures.push({ sourceId, drimeId, title: page.title || "Untitled", reason });
        log(`${"  ".repeat(depth)}  ⚠ body not written: ${page.title} — ${reason.slice(0, 80)}`);
        return drimeId;
      }
      // Host filter rejected the body. Isolate the offending block(s), replace
      // each with a notice linking to the source, and write everything else.
      try {
        const flagged = await findFlaggedIndices(drime, drimeId, content, page.title || "Untitled", pause);
        const safe = content.map((b, i) => (flagged.has(i) ? skippedBlockNotice(srcUrl) : b));
        await drime.writeContent(drimeId, safe, page.title || "Untitled", blockNotePlain(safe), meta);
        manifest[sourceId] = { drimeId, title, done: true }; persist();
        blocksIsolated += flagged.size;
        log(`${"  ".repeat(depth)}  ⚠ ${flagged.size} block(s) filtered by host; rest of page imported`);
      } catch (e2: any) {
        const reason = String(e2?.message ?? e2);
        failures.push({ sourceId, drimeId, title: page.title || "Untitled", reason });
        log(`${"  ".repeat(depth)}  ⚠ body not written: ${page.title} — ${reason.slice(0, 80)}`);
      }
    }
    return drimeId;
  };

  const rootId = await go(rootSourceId, undefined, 0);
  if (!rootId) throw new Error(`could not migrate root page ${rootSourceId}`);
  return { rootId, rootUrl: dry ? "(dry run)" : drime.pageUrl(rootId), pages, databases, rows, rowBodies, blocksIsolated, failures };
}
