/**
 * Recursive page-tree migration: any Notion source -> Drime Pages.
 *
 * One engine for every shell (CLI, extension, tests). It brings the whole tree:
 *  - every sub-page (recursively, up to maxDepth) becomes a Drime note linked by
 *    parent_id, with a native subPage block where the child link sat;
 *  - every database becomes a real Drime database (schema, rows, values), and
 *    each row's own page body becomes that row's note;
 *  - body images are re-hosted on Drime (Notion serves expiring signed URLs).
 *
 * Properties:
 *  - Resumable + idempotent: progress lives in a StateStore (the shared ID map).
 *    A re-run skips finished pages and reuses notes of unfinished ones.
 *  - Incremental: with `incremental`, a finished page whose source changed
 *    (editedAt differs) is rewritten in place; unchanged pages are skipped.
 *  - Ordered concurrency: child shells are created in source order (stable
 *    sidebar order), then filled concurrently under a request semaphore.
 *  - Cancelable, observable (events), dry-run capable, and self-verifying
 *    (`verify` re-reads each note and compares stored vs sent block counts).
 *  - Host-filter tolerant: if Drime's WAF rejects a body, the offending blocks
 *    are isolated by bisection and replaced with a notice; the rest imports.
 */
import type { IRBlock, IRPage, IRDatabase, IRInline } from "../ir.ts";
import { pagePlainText, hydrateRowBodies, plainText } from "../ir.ts";
import { uuid } from "../uuid.ts";
import { pageToBlockNote } from "../mapping/ir-to-blocknote.ts";
import { buildDatabaseOnNote, inlineDatabaseBlock, linkDrimeRelations, type DrimeClient, type UploadedFile, type RelationJob } from "../adapters/drime.ts";
import { memoryStore, targetOf, type IdMap, type StateStore } from "./state.ts";

export interface TreeSource {
  getPageById(id: string): Promise<IRPage>;
  getDatabase?(id: string): Promise<IRDatabase>;
}

export type MigrateEvent =
  | { type: "page"; depth: number; sourceId: string; title: string; action: "create" | "update" | "skip" }
  | { type: "database"; depth: number; title: string; rows: number; rowBodies: number }
  | { type: "progress"; done: number; discovered: number }
  | { type: "log"; depth: number; line: string }
  | { type: "warn"; depth: number; line: string };

export type MigrateOptions = {
  maxDepth?: number;       // default 8
  delayMs?: number;        // politeness before each network call; default 250 (+ jitter)
  concurrency?: number;    // parallel network calls; default 1
  dryRun?: boolean;        // read + count only; never writes
  incremental?: boolean;   // rewrite finished pages whose source changed
  verify?: boolean;        // re-read each written note and compare block counts
  rehostImages?: boolean;  // default true
  store?: StateStore;      // default: in-memory
  isCancelled?: () => boolean;
  onEvent?: (e: MigrateEvent) => void;
  /** Called after each database is created (relations pass, sync hooks). */
  onDatabase?: (db: IRDatabase, created: { dbId: string; rowIds: (string | undefined)[]; fieldIds: Record<string, string> }) => Promise<void> | void;
  /** Relations pass at the end of the run (default true): relation columns
   *  whose target database was migrated become real Drime relation fields. */
  relations?: boolean;
  /** Called for every attachment uploaded into Drime. */
  onUpload?: (f: UploadedFile) => void;
};

export type MigrateFailure = { sourceId: string; drimeId: string; title: string; reason: string };
export type VerifyEntry = { sourceId: string; title: string; sent: number; stored: number; ok: boolean };

export type MigrateResult = {
  rootId: string;
  rootUrl: string;
  pages: number;           // notes created
  updated: number;         // notes rewritten (incremental)
  skipped: number;         // finished pages left alone
  databases: number;
  rows: number;
  rowBodies: number;
  blocksIsolated: number;
  failures: MigrateFailure[];
  verify: VerifyEntry[];
  cancelled: boolean;
  dryRun: boolean;
  idMap: IdMap;
  /** relation columns converted to real Drime relations by the end pass */
  relationsLinked?: number;
};

export class CancelledError extends Error { constructor() { super("cancelled"); this.name = "CancelledError"; } }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function isWafError(e: any): boolean {
  return /\b403\b|WAF/i.test(String(e?.message ?? e));
}
const isRateLimit = (e: any) => /\b429\b|\b503\b/.test(String(e?.message ?? e));

export function collectBlocks(blocks: IRBlock[], type: string): IRBlock[] {
  const out: IRBlock[] = [];
  const walk = (bs: IRBlock[]) => { for (const b of bs) { if (b.type === type) out.push(b); if (b.children) walk(b.children); } };
  walk(blocks);
  return out;
}

/** Count blocks in a BlockNote doc, nested children included. */
export function countBlockNote(blocks: any[]): number {
  let n = 0;
  for (const b of blocks ?? []) n += 1 + countBlockNote(b?.children ?? []);
  return n;
}

/** Plain text of BlockNote content (for `plain_text`). Must be derived from
 *  the blocks actually written, or a dropped block's text would ride along. */
export function blockNotePlain(blocks: any[]): string {
  const out: string[] = [];
  const walk = (bs: any[]) => {
    for (const b of bs ?? []) {
      const inline = (cs: any) => {
        for (const c of Array.isArray(cs) ? cs : []) {
          if (typeof c?.text === "string") out.push(c.text);
          else if (Array.isArray(c?.content)) for (const l of c.content) if (typeof l?.text === "string") out.push(l.text);
        }
      };
      if (Array.isArray(b?.content)) inline(b.content);
      else if (Array.isArray(b?.content?.rows)) for (const r of b.content.rows) for (const cell of r?.cells ?? []) inline(Array.isArray(cell) ? cell : cell?.content);
      if (Array.isArray(b?.children)) walk(b.children);
    }
  };
  walk(blocks);
  return out.join("\n");
}

/** Re-host image urls in a BlockNote doc onto Drime (in place). Attachment
 *  blocks (file / video / audio) are copied into Drime too (generic uploader,
 *  50 MB cap); a failed copy keeps the original url. */
export async function rehostBodyImages(drime: DrimeClient, blocks: any[], cache: Map<string, string>, onUpload?: (f: UploadedFile) => void): Promise<void> {
  for (const b of blocks ?? []) {
    if (b?.type === "image" && typeof b?.props?.url === "string" && b.props.url) {
      const u = await drime.resolveImageUrl(b.props.url, cache);
      if (u) b.props.url = u;
    }
    if ((b?.type === "file" || b?.type === "video" || b?.type === "audio") && typeof b?.props?.url === "string" && b.props.url) {
      b.props.url = await drime.resolveFileUrl(b.props.url, cache, { force: true, onUpload });
    }
    if (Array.isArray(b?.children)) await rehostBodyImages(drime, b.children, cache, onUpload);
  }
}

/** Re-point page / database mentions (and synced-block pointers) at the
 *  migrated Drime pages, in place. `targetUrl(sourceId)` returns the Drime
 *  url when that source page is (being) migrated; otherwise the source link
 *  is kept. Returns how many links were re-pointed. */
export function resolveMentions(blocks: IRBlock[], targetUrl: (sourceId: string) => string | undefined): number {
  let n = 0;
  const runs = (rs: IRInline[] | undefined) => {
    for (const r of rs ?? []) {
      const m = r.mention;
      if (m && (m.type === "page" || m.type === "database")) {
        const u = targetUrl(m.id);
        if (u) { r.href = u; n++; }
      }
    }
  };
  const walk = (bs: IRBlock[]) => {
    for (const b of bs) {
      runs(b.text);
      for (const row of b.tableRows ?? []) for (const cell of row) runs(cell);
      if (b.database) for (const r of b.database.rows) if (r.body) walk(r.body);
      if (b.children) walk(b.children);
    }
  };
  walk(blocks);
  return n;
}

export function skippedBlockNotice(sourceUrl: string): Record<string, unknown> {
  return {
    id: uuid(),
    type: "callout",
    props: { backgroundColor: "default", textColor: "default", textAlignment: "left", emoji: "⚠️" },
    content: [
      { type: "text", text: "A block from the original couldn’t be imported automatically (the host’s security filter flagged its content). ", styles: {} },
      ...(sourceUrl ? [{ type: "link", href: sourceUrl, content: [{ type: "text", text: "View the original", styles: {} }] }] : []),
    ],
    children: [],
  };
}

/** Find which top-level blocks the host rejects, by bisection. A probe write
 *  that is rejected as WAF means "flagged"; throttling is retried, not judged. */
export async function findFlaggedIndices(drime: DrimeClient, noteId: string, content: unknown[], title: string, pause: () => Promise<void> = async () => {}): Promise<Set<number>> {
  const flagged = new Set<number>();
  const test = async (idxs: number[]): Promise<boolean> => {
    const sub = idxs.map((i) => content[i]);
    for (let attempt = 0; attempt < 6; attempt++) {
      await pause();
      try { await drime.writeContent(noteId, sub, title, "probe"); return true; }
      catch (e) {
        if (isWafError(e)) return false;
        if (isRateLimit(e)) { await sleep(1500 * (attempt + 1)); continue; }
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

/** Write a page body; on a host-filter rejection isolate + replace the
 *  offending blocks. Returns the content actually stored and how many blocks
 *  were isolated. */
export async function writeBodyResilient(
  drime: DrimeClient, noteId: string, content: any[], title: string, plain: string,
  meta: { icon?: string; cover?: string }, sourceUrl: string, pause: () => Promise<void> = async () => {},
): Promise<{ written: any[]; isolated: number }> {
  try {
    await drime.writeContent(noteId, content, title, plain, meta);
    return { written: content, isolated: 0 };
  } catch (e) {
    if (!isWafError(e)) throw e;
  }
  const flagged = await findFlaggedIndices(drime, noteId, content, title, pause);
  const safe = content.map((b, i) => (flagged.has(i) ? skippedBlockNotice(sourceUrl) : b));
  await drime.writeContent(noteId, safe, title, blockNotePlain(safe), meta);
  return { written: safe, isolated: flagged.size };
}

/** Bounded-parallelism gate for network calls (never held across awaits of children). */
function semaphore(n: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { return await fn(); }
    finally { active--; waiting.shift()?.(); }
  };
}

const titleOf = (t: IRInline[] | undefined) => plainText(t).trim();

export async function migrateTree(
  source: TreeSource,
  drime: DrimeClient,
  rootSourceId: string,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  const maxDepth = opts.maxDepth ?? 8;
  const delayMs = opts.delayMs ?? 250;
  const dry = !!opts.dryRun;
  const store = opts.store ?? memoryStore();
  const emit = opts.onEvent ?? (() => {});
  const log = (depth: number, line: string) => emit({ type: "log", depth, line });
  const warn = (depth: number, line: string) => emit({ type: "warn", depth, line });
  const pause = (): Promise<void> => (delayMs > 0 ? sleep(delayMs + Math.random() * 150) : Promise.resolve());
  const gate = semaphore(Math.max(1, opts.concurrency ?? 1));
  const slot = <T>(fn: () => Promise<T>): Promise<T> => gate(async () => { await pause(); return fn(); });
  const checkCancel = () => { if (opts.isCancelled?.()) throw new CancelledError(); };

  const map: IdMap = await store.load();
  let saving: Promise<void> = Promise.resolve();
  const persist = () => { if (dry) return saving; saving = saving.then(() => store.save(map)).catch(() => {}); return saving; };
  const now = () => new Date().toISOString();

  const seen = new Map<string, string>(); // sourceId -> drime id (this run)
  const inProgress = new Set<string>();
  const counted = new Set<string>(); // sub-pages already added to `discovered`
  const imageCache = new Map<string, string>();
  const failures: MigrateFailure[] = [];
  const verify: VerifyEntry[] = [];
  let pages = 0, updated = 0, skipped = 0, databases = 0, rows = 0, rowBodies = 0, blocksIsolated = 0;
  let discovered = 1, done = 0;
  const progress = () => emit({ type: "progress", done, discovered });
  const relationJobs: RelationJob[] = [];
  // Source page/database id -> its Drime page url (pages, or the note hosting a database).
  const mentionUrl = (sid: string): string | undefined => {
    const e = map[sid] ?? map[sid.replace(/-/g, "")];
    const dashed = /^[0-9a-f]{32}$/i.test(sid) ? `${sid.slice(0, 8)}-${sid.slice(8, 12)}-${sid.slice(12, 16)}-${sid.slice(16, 20)}-${sid.slice(20)}` : sid;
    const entry = e ?? map[dashed];
    if (!entry) return seen.has(sid) ? drime.pageUrl(seen.get(sid)!) : undefined;
    if (entry.kind === "page") return drime.pageUrl(entry.targetId);
    if (entry.kind === "database" && entry.parentSourceId) { const host = targetOf(map, entry.parentSourceId); return host ? drime.pageUrl(host) : undefined; }
    return undefined;
  };

  const buildDb = async (noteSourceId: string, noteId: string, db: IRDatabase, depth: number): Promise<{ dbId: string; viewId: string }> => {
    const key = db.sourceId;
    const prior = key ? map[key] : undefined;
    if (prior?.done && prior.viewId) return { dbId: prior.targetId, viewId: prior.viewId };
    try {
      await hydrateRowBodies(db, (id) => slot(() => source.getPageById(id)), { isCancelled: opts.isCancelled });
    } catch (e) {
      // hydrateRowBodies stops with a plain Error on cancel; surface it as a real cancel so
      // the page is NOT marked done without its database (a resume must rebuild it).
      if (opts.isCancelled?.()) throw new CancelledError();
      throw e;
    }
    checkCancel();
    const withBody = db.rows.filter((r) => r.body?.length).length;
    databases++; rows += db.rows.length; rowBodies += withBody;
    emit({ type: "database", depth, title: db.title, rows: db.rows.length, rowBodies: withBody });
    if (dry) return { dbId: `dry-db-${databases}`, viewId: "dry-view" };
    for (const r of db.rows) if (r.body) resolveMentions(r.body, mentionUrl);
    const created = await gate(() => buildDatabaseOnNote(drime, noteId, db, { onUpload: opts.onUpload }));
    if (db.properties.some((p) => p.type === "relation" && p.relationDbSourceId)) relationJobs.push({ db, created });
    if (key) map[key] = { kind: "database", targetId: created.dbId, viewId: created.viewId, title: db.title, done: true, parentSourceId: noteSourceId, updatedAt: now() };
    db.rows.forEach((r, i) => {
      const rid = created.rowIds[i];
      if (r.sourceId && rid) map[r.sourceId] = { kind: "row", targetId: rid, dbId: created.dbId, title: r.title, done: true, parentSourceId: key, updatedAt: now() };
    });
    await persist();
    if (opts.onDatabase) await opts.onDatabase(db, created);
    return { dbId: created.dbId, viewId: created.viewId };
  };

  const go = async (sourceId: string, parentDrimeId: string | undefined, depth: number, parentSourceId?: string): Promise<string | undefined> => {
    checkCancel();
    const existing = seen.get(sourceId);
    if (existing && map[sourceId]?.done) return existing;
    if (inProgress.has(sourceId)) return seen.get(sourceId); // cycle / shared sub-page
    inProgress.add(sourceId);

    let page: IRPage;
    try {
      page = await slot(() => source.getPageById(sourceId));
    } catch (e: any) {
      if (e instanceof CancelledError) throw e;
      warn(depth, `skip ${sourceId}: ${e?.message ?? e}`);
      return seen.get(sourceId);
    }
    const title = page.title || "Untitled";
    const prior = map[sourceId];
    const changed = !!(opts.incremental && prior?.done && page.editedAt && page.editedAt !== prior.sourceEditedAt);
    if (prior?.done && !changed) {
      seen.set(sourceId, prior.targetId);
      skipped++; done++; progress();
      emit({ type: "page", depth, sourceId, title, action: "skip" });
      // Still walk children: new sub-pages may have appeared under an old page.
      if (opts.incremental) await walkChildren(page, prior.targetId, depth, sourceId);
      return prior.targetId;
    }

    let drimeId: string;
    if (prior?.targetId) drimeId = prior.targetId;
    else if (dry) { drimeId = `dry-${sourceId}`; pages++; }
    else { const note = await slot(() => drime.createNote(title, parentDrimeId)); drimeId = note.id; pages++; }
    if (changed) updated++;
    seen.set(sourceId, drimeId);
    if (!dry) { map[sourceId] = { ...(prior ?? {}), kind: "page", targetId: drimeId, title, done: false, ...(parentSourceId ? { parentSourceId } : {}), updatedAt: now() }; await persist(); }
    emit({ type: "page", depth, sourceId, title, action: prior?.targetId ? "update" : "create" });

    // Sub-page notes first, so mentions in inline-database rows can link them.
    const kids = collectBlocks(page.blocks, "child_page").filter((b) => b.sourceId);
    if (kids.length && depth < maxDepth && collectBlocks(page.blocks, "child_database").length) await createShells(kids, drimeId, depth, sourceId);

    // Inline databases -> real Drime databases on this note.
    for (const cdb of collectBlocks(page.blocks, "child_database")) {
      checkCancel();
      if (!cdb.database && cdb.sourceId && source.getDatabase) {
        try { cdb.database = await slot(() => source.getDatabase!(cdb.sourceId!)); }
        catch (e: any) { warn(depth, `fetch db ${cdb.sourceId}: ${e?.message ?? e}`); }
      }
      if (!cdb.database) continue;
      try {
        const { dbId, viewId } = await buildDb(sourceId, drimeId, cdb.database, depth);
        cdb.targetDbId = dbId; cdb.targetViewId = viewId;
      } catch (e: any) { if (e instanceof CancelledError) throw e; warn(depth, `inline db failed: ${e?.message ?? e}`); }
    }

    await walkChildren(page, drimeId, depth, sourceId);
    checkCancel();

    if (!dry) resolveMentions(page.blocks, mentionUrl);
    const content = pageToBlockNote(page);
    if (!dry && opts.rehostImages !== false) await rehostBodyImages(drime, content, imageCache, opts.onUpload);
    if (page.database) {
      try {
        const { dbId, viewId } = await buildDb(sourceId, drimeId, page.database, depth);
        content.push(inlineDatabaseBlock(dbId, viewId) as any);
      } catch (e: any) { if (e instanceof CancelledError) throw e; warn(depth, `db failed: ${e?.message ?? e}`); }
    }
    if (dry) { done++; progress(); return drimeId; }

    try {
      const { written, isolated } = await gate(async () => {
        await pause();
        return writeBodyResilient(drime, drimeId, content, title, isolatedPlain(page, content), { icon: page.icon, cover: page.cover }, page.sourceUrl ?? "", pause);
      });
      blocksIsolated += isolated;
      if (isolated) warn(depth, `${isolated} block(s) filtered by host; rest of "${title}" imported`);
      let stored: number | undefined;
      if (opts.verify) {
        const sent = countBlockNote(written);
        try {
          const n = await slot(() => drime.getNote(drimeId));
          stored = countBlockNote(JSON.parse(n?.content_json ?? "[]"));
        } catch { stored = -1; }
        const ok = stored === sent;
        verify.push({ sourceId, title, sent, stored, ok });
        if (!ok) warn(depth, `verify: "${title}" sent ${sent} blocks, Drime stored ${stored}`);
      }
      map[sourceId] = { ...map[sourceId], done: true, sourceEditedAt: page.editedAt, ...(stored !== undefined ? { blocksOut: stored } : {}), updatedAt: now() };
      delete map[sourceId].error;
      await persist();
    } catch (e: any) {
      if (e instanceof CancelledError) throw e;
      const reason = String(e?.message ?? e);
      failures.push({ sourceId, drimeId, title, reason });
      map[sourceId] = { ...map[sourceId], error: reason.slice(0, 300), updatedAt: now() };
      await persist();
      warn(depth, `body not written: ${title} — ${reason.slice(0, 100)}`);
    }
    done++; progress();
    return drimeId;
  };

  // plain_text for a write: from the IR when nothing was isolated.
  const isolatedPlain = (page: IRPage, _content: any[]) => pagePlainText(page);

  /** Create child shells in source order, then fill them concurrently. */
  async function walkChildren(page: IRPage, drimeId: string, depth: number, parentSourceId: string) {
    const childBlocks = collectBlocks(page.blocks, "child_page").filter((b) => b.sourceId);
    if (!childBlocks.length) return;
    if (depth >= maxDepth) { log(depth, `(max depth; ${childBlocks.length} sub-page(s) left as links)`); return; }
    await createShells(childBlocks, drimeId, depth, parentSourceId);
    await Promise.all(childBlocks.map(async (cb) => {
      try {
        const id = await go(cb.sourceId!, drimeId, depth + 1, parentSourceId);
        if (id) cb.targetId = id;
      } catch (e: any) {
        if (e instanceof CancelledError) throw e;
        warn(depth, `sub-page failed (${cb.sourceId}): ${e?.message ?? e}`);
      }
    }));
  }

  /** Create the Drime notes for a page's sub-pages (in source order) before
   *  anything that may link to them is written (inline databases, body). */
  async function createShells(childBlocks: IRBlock[], drimeId: string, depth: number, parentSourceId: string) {
    const fresh = childBlocks.filter((b) => !seen.has(b.sourceId!) && !counted.has(b.sourceId!));
    for (const b of fresh) counted.add(b.sourceId!);
    discovered += fresh.length; progress();
    for (const cb of childBlocks) {
      checkCancel();
      const sid = cb.sourceId!;
      if (seen.has(sid) || map[sid]?.targetId) continue;
      if (dry) continue;
      try {
        const note = await slot(() => drime.createNote(titleOf(cb.text) || "Untitled", drimeId));
        pages++;
        seen.set(sid, note.id);
        map[sid] = { kind: "page", targetId: note.id, title: titleOf(cb.text) || "Untitled", done: false, parentSourceId, updatedAt: now() };
      } catch (e: any) { warn(depth, `could not create sub-page "${titleOf(cb.text)}": ${e?.message ?? e}`); }
    }
    await persist();
  }

  let rootId: string | undefined;
  let cancelled = false;
  try {
    rootId = await go(rootSourceId, undefined, 0);
  } catch (e) {
    if (!(e instanceof CancelledError)) throw e;
    cancelled = true;
    rootId = seen.get(rootSourceId) ?? map[rootSourceId]?.targetId;
  }
  // End-of-run relations pass: every database now exists, so relation
  // columns can point at real Drime rows through the shared ID map.
  let relationsLinked = 0;
  if (!dry && !cancelled && opts.relations !== false && relationJobs.length) {
    const lookup = (kind: "database" | "row") => (sid: string) => {
      const e = map[sid] ?? map[sid.replace(/-/g, "")];
      return e && e.kind === kind ? e.targetId : undefined;
    };
    try {
      relationsLinked = await linkDrimeRelations(drime, relationJobs, lookup("database"), lookup("row"), (l) => log(0, l));
    } catch (e: any) { warn(0, `relations pass failed: ${e?.message ?? e}`); }
  }
  await persist();
  if (!rootId && !cancelled) throw new Error(`could not migrate root page ${rootSourceId}`);
  return {
    rootId: rootId ?? "",
    rootUrl: dry ? "(dry run)" : rootId ? drime.pageUrl(rootId) : "",
    pages, updated, skipped, databases, rows, rowBodies, blocksIsolated, failures, verify, cancelled, dryRun: dry,
    idMap: map, relationsLinked,
  };
}
