/**
 * Browser-safe port of packages/cli/src/migrate.ts (recursive Notion -> Drime
 * tree migration) for the extension service worker.
 *
 * Differences from the CLI version:
 *  - no node:fs / node:crypto: progress lives in memory, ids via globalThis.crypto;
 *  - structured progress events (for the job page) instead of plain log lines;
 *  - cooperative cancel: `shouldCancel()` is checked between pages / databases;
 *  - `dryRun`: reads the whole tree and counts pages/databases/rows WITHOUT
 *    touching Drime (no DrimeClient needed).
 */
import {
  pagePlainText, pageToBlockNote, buildDatabaseOnNote, inlineDatabaseBlock, hydrateRowBodies,
  type IRBlock, type IRPage, type IRDatabase, type DrimeClient,
} from "@drime-notion/core";

/** Any Notion source that can drive a tree walk (NotionSource or NotionPublicSource). */
export interface TreeSource {
  getPageById(id: string): Promise<IRPage>;
  getDatabase?(id: string): Promise<IRDatabase>;
}

export type ProgressEvent =
  | { type: "page"; depth: number; title: string; pages: number; databases: number; rows: number }
  | { type: "log"; depth: number; line: string }
  | { type: "warn"; depth: number; line: string };

export type MigrateOptions = {
  maxDepth?: number;          // default 8
  delayMs?: number;           // politeness between API calls; default 250 (+ jitter)
  dryRun?: boolean;           // read + count only; never writes
  shouldCancel?: () => boolean;
  onProgress?: (e: ProgressEvent) => void;
};

export type MigrateFailure = { sourceId: string; drimeId: string; title: string; reason: string };

export type MigrateResult = {
  rootId: string;
  rootUrl: string;
  pages: number;
  databases: number;
  rows: number;
  rowBodies: number;          // rows carrying their own page body
  blocksIsolated: number;
  failures: MigrateFailure[];
  cancelled: boolean;
  dryRun: boolean;
};

export class CancelledError extends Error { constructor() { super("cancelled"); } }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => globalThis.crypto.randomUUID();

function isWafError(e: any): boolean {
  return /\b403\b|WAF/i.test(String(e?.message ?? e));
}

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

/** Re-host body images (Notion serves expiring signed URLs) on Drime. */
async function rehostBodyImages(drime: DrimeClient, blocks: any[], cache: Map<string, string>): Promise<void> {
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
    id: uuid(),
    type: "callout",
    props: { backgroundColor: "default", textColor: "default", textAlignment: "left", emoji: "⚠️" },
    content: [
      { type: "text", text: "A block from the original couldn’t be imported automatically (the host’s security filter flagged its content). ", styles: {} },
      { type: "link", href: sourceUrl, content: [{ type: "text", text: "View the original", styles: {} }] },
    ],
    children: [],
  };
}

/** Bisect to find the top-level blocks the host's WAF rejects (see CLI migrate.ts). */
async function findFlaggedIndices(drime: DrimeClient, noteId: string, content: unknown[], title: string, pause: () => Promise<void>): Promise<Set<number>> {
  const flagged = new Set<number>();
  const test = async (idxs: number[]): Promise<boolean> => {
    const sub = idxs.map((i) => content[i]);
    for (let attempt = 0; attempt < 6; attempt++) {
      await pause();
      try { await drime.writeContent(noteId, sub, title, "probe"); return true; }
      catch (e) {
        if (isWafError(e)) return false;
        if (/\b429\b|\b503\b/.test(String((e as any)?.message ?? e))) { await sleep(1500 * (attempt + 1)); continue; }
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

export async function migrateTree(
  source: TreeSource,
  drime: DrimeClient | undefined,
  rootSourceId: string,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  const maxDepth = opts.maxDepth ?? 8;
  const delayMs = opts.delayMs ?? 250;
  const dryRun = !!opts.dryRun;
  if (!dryRun && !drime) throw new Error("migrateTree: a DrimeClient is required unless dryRun");
  const emit = opts.onProgress ?? (() => {});
  const log = (depth: number, line: string) => emit({ type: "log", depth, line });
  const warn = (depth: number, line: string) => emit({ type: "warn", depth, line });
  const checkCancel = () => { if (opts.shouldCancel?.()) throw new CancelledError(); };
  const pause = async () => { checkCancel(); await sleep(delayMs + Math.random() * 150); };

  const seen = new Map<string, string>(); // sourceId -> drime noteId (in-memory progress)
  const imageCache = new Map<string, string>();
  const failures: MigrateFailure[] = [];
  let pages = 0, databases = 0, rows = 0, rowBodies = 0, blocksIsolated = 0;

  const countDb = (db: IRDatabase) => {
    databases++; rows += db.rows.length;
    rowBodies += db.rows.filter((r: any) => Array.isArray(r?.body) && r.body.length).length;
  };

  // Public scrape lists rows without bodies (hasBody + sourceId); fetch them so
  // row pages carry over. Official-API rows already arrive with row.body.
  const hydrate = async (db: IRDatabase, depth: number) => {
    const pending = db.rows.filter((r) => r.hasBody && !r.body?.length).length;
    if (!pending) return;
    log(depth, `fetching ${pending} row bodies for "${db.title || "Database"}"`);
    await hydrateRowBodies(db, (id) => source.getPageById(id), { pause });
    checkCancel(); // hydrateRowBodies swallows per-row errors, incl. our cancel
  };

  const buildDb = async (noteId: string, db: IRDatabase): Promise<{ dbId: string; viewId: string }> => {
    if (dryRun) return { dbId: `dry-db-${uuid()}`, viewId: "dry-view" };
    return buildDatabaseOnNote(drime!, noteId, db);
  };

  const go = async (sourceId: string, parentDrimeId: string | undefined, depth: number): Promise<string | undefined> => {
    checkCancel();
    const existing = seen.get(sourceId);
    if (existing) return existing; // shared sub-page / cycle

    let page: IRPage;
    try { page = await source.getPageById(sourceId); }
    catch (e: any) { warn(depth, `skip ${sourceId}: ${e?.message ?? e}`); return undefined; }

    const title = page.title || "Untitled";
    let drimeId: string;
    if (dryRun) drimeId = `dry-${uuid()}`;
    else drimeId = (await drime!.createNote(title, parentDrimeId)).id;
    pages++;
    seen.set(sourceId, drimeId);

    emit({ type: "page", depth, title: title + (page.database ? ` [db: ${page.database.rows.length} rows]` : ""), pages, databases, rows });

    // Inline databases -> real Drime databases on this note.
    for (const cdb of collect(page.blocks, "child_database")) {
      checkCancel();
      if (!cdb.database && cdb.sourceId && source.getDatabase) {
        try { cdb.database = await source.getDatabase(cdb.sourceId); }
        catch (e: any) { warn(depth + 1, `fetch db ${cdb.sourceId}: ${e?.message ?? e}`); }
      }
      if (!cdb.database) continue;
      await hydrate(cdb.database, depth + 1);
      await pause();
      try {
        const { dbId, viewId } = await buildDb(drimeId, cdb.database);
        cdb.targetDbId = dbId; cdb.targetViewId = viewId;
        countDb(cdb.database);
        log(depth + 1, `▦ ${cdb.database.title || "Database"} (${cdb.database.rows.length} rows)`);
      } catch (e: any) {
        if (e instanceof CancelledError) throw e;
        warn(depth + 1, `inline db failed: ${e?.message ?? e}`);
      }
    }

    // Recurse sub-pages.
    const childBlocks = collect(page.blocks, "child_page");
    if (depth >= maxDepth) {
      if (childBlocks.length) log(depth + 1, `(max depth; ${childBlocks.length} sub-page(s) left as links)`);
    } else {
      for (const cb of childBlocks) {
        if (!cb.sourceId) continue;
        await pause();
        try {
          const childId = await go(cb.sourceId, drimeId, depth + 1);
          if (childId) cb.targetId = childId;
        } catch (e: any) {
          if (e instanceof CancelledError) throw e;
          warn(depth + 1, `sub-page failed (${cb.sourceId}): ${e?.message ?? e}`);
        }
      }
    }

    // Page that IS a database (public scrape) -> host it on this note.
    if (page.database) await hydrate(page.database, depth + 1);
    if (dryRun) {
      if (page.database) countDb(page.database);
      return drimeId;
    }
    const content = pageToBlockNote(page);
    await rehostBodyImages(drime!, content, imageCache);
    if (page.database) {
      await pause();
      try {
        const { dbId, viewId } = await buildDb(drimeId, page.database);
        content.push(inlineDatabaseBlock(dbId, viewId) as any);
        countDb(page.database);
      } catch (e: any) {
        if (e instanceof CancelledError) throw e;
        warn(depth + 1, `db failed: ${e?.message ?? e}`);
      }
    }

    await pause();
    const meta = { icon: page.icon, cover: page.cover };
    try {
      await drime!.writeContent(drimeId, content, title, pagePlainText(page), meta);
    } catch (e: any) {
      if (!isWafError(e)) {
        const reason = String(e?.message ?? e);
        failures.push({ sourceId, drimeId, title, reason });
        warn(depth + 1, `body not written: ${title} — ${reason.slice(0, 80)}`);
        return drimeId;
      }
      try {
        const flagged = await findFlaggedIndices(drime!, drimeId, content, title, pause);
        const safe = content.map((b, i) => (flagged.has(i) ? skippedBlockNotice(page.sourceUrl ?? "") : b));
        await drime!.writeContent(drimeId, safe, title, blockNotePlain(safe), meta);
        blocksIsolated += flagged.size;
        warn(depth + 1, `${flagged.size} block(s) filtered by host; rest of page imported`);
      } catch (e2: any) {
        if (e2 instanceof CancelledError) throw e2;
        const reason = String(e2?.message ?? e2);
        failures.push({ sourceId, drimeId, title, reason });
        warn(depth + 1, `body not written: ${title} — ${reason.slice(0, 80)}`);
      }
    }
    return drimeId;
  };

  let rootId: string | undefined;
  let cancelled = false;
  try {
    rootId = await go(rootSourceId, undefined, 0);
    if (!rootId) throw new Error(`could not read root page ${rootSourceId}`);
  } catch (e) {
    if (!(e instanceof CancelledError)) throw e;
    cancelled = true;
    rootId = seen.get(rootSourceId);
  }
  const rootUrl = rootId && !dryRun && drime ? drime.pageUrl(rootId) : "";
  return { rootId: rootId ?? "", rootUrl, pages, databases, rows, rowBodies, blocksIsolated, failures, cancelled, dryRun };
}
