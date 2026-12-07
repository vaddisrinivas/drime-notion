/**
 * Incremental (one- or two-way) sync between a Notion page tree and the Drime
 * notes it was migrated to.
 *
 *  1. plan   — read both sides of every mapped page, detect changes by content
 *              hash, decide per page (see plan.ts `decide`);
 *  2. delete — with --propagate-deletes, trash/archive the other side;
 *  3. pull   — two-way: write Drime-changed pages back into Notion;
 *  4. push   — run the migration engine (incremental) through a *gating*
 *              source: pages the plan says to push look "changed" to the
 *              engine, every other mapped page looks unchanged, so the engine
 *              rewrites exactly the planned pages and still discovers + creates
 *              new sub-pages. Sub-page links / databases stay engine-managed;
 *  5. record — re-read what was written and store both sides' hashes + times.
 *
 * Nothing is overwritten unless the plan said so; conflicts are reported and
 * left untouched (their stored baseline is kept, so they stay reported).
 */
import type { IRPage, IRBlock } from "../ir.ts";
import type { DrimeClient } from "../adapters/drime.ts";
import { migrateTree, type MigrateEvent, type MigrateResult, type TreeSource } from "../migrate/engine.ts";
import { memoryStore, type IdMap, type StateStore } from "../migrate/state.ts";
import { hashPage, countIRBlocks } from "./hash.ts";
import { noDash, memorySyncStore, normalizeSyncState, type SyncStateStore, type SyncPageState } from "./state.ts";
import { DeletedError, drimeSide as makeDrimeSide, type NotionSide, type DrimeSide } from "./sides.ts";
import { planSync, planSummary, type ConflictPolicy, type PagePlan, type SyncPlan } from "./plan.ts";

export type SyncOptions = {
  rootSourceId: string;
  notion: NotionSide;
  drime: DrimeClient;
  /** Override the Drime reader (tests); default drimeSide(drime). */
  drimeSide?: DrimeSide;
  store?: StateStore;          // the migration ID map (shared with migrate)
  syncStore?: SyncStateStore;  // sync metadata
  twoWay?: boolean;
  policy?: ConflictPolicy;
  propagateDeletes?: boolean;
  dryRun?: boolean;
  maxDepth?: number;
  concurrency?: number;
  delayMs?: number;
  rehostImages?: boolean;
  isCancelled?: () => boolean;
  onEvent?: (e: MigrateEvent) => void;
  onLog?: (line: string) => void;
};

export type SyncItem = { sourceId: string; targetId?: string; title: string; reason?: string };

export type SyncReport = {
  rootSourceId: string;
  dryRun: boolean;
  twoWay: boolean;
  policy: ConflictPolicy;
  created: SyncItem[];        // new Drime notes (new Notion pages, or first migration)
  updated: SyncItem[];        // Notion -> Drime rewrites
  pulled: SyncItem[];         // Drime -> Notion rewrites
  unchanged: number;
  conflicts: SyncItem[];
  drimeChanged: SyncItem[];   // one-way: Drime edits detected and left alone
  deleted: { trashedInDrime: SyncItem[]; archivedInNotion: SyncItem[]; reported: SyncItem[] };
  failures: SyncItem[];
  cancelled: boolean;
  engine?: Omit<MigrateResult, "idMap">;
  plan: ReturnType<typeof planSummary>;
};

const item = (p: PagePlan, reason = p.reason): SyncItem => ({ sourceId: p.sourceId, targetId: p.targetId, title: p.title, ...(reason ? { reason } : {}) });

/** TreeSource that serves cached plan reads and gates the engine's
 *  incremental check via editedAt. */
function gatingSource(notion: NotionSide, map: IdMap, plan: SyncPlan, push: Set<string>, hold: Set<string>, refused: Set<string>, fetched: Map<string, IRPage>): TreeSource {
  const cache = new Map<string, IRPage>();
  for (const p of plan.pages) if (p.notionPage) cache.set(noDash(p.sourceId), p.notionPage);
  const entryOf = (id: string) => map[id] ?? Object.entries(map).find(([k]) => noDash(k) === noDash(id))?.[1];
  // Pages deleted/forgotten this run must not be re-created through a stale
  // sub-page link: drop those links from every page handed to the engine.
  const dropRefused = (bs: IRBlock[]): IRBlock[] => bs
    .filter((b) => !(b.type === "child_page" && b.sourceId && refused.has(noDash(b.sourceId))))
    .map((b) => (b.children ? { ...b, children: dropRefused(b.children) } : b));
  return {
    async getPageById(id: string): Promise<IRPage> {
      const k = noDash(id);
      if (refused.has(k) || (hold.has(k) && !cache.has(k))) throw new DeletedError("not synced this run");
      let page = cache.get(k);
      if (!page) { page = await notion.getPageById(id); cache.set(k, page); }
      fetched.set(k, structuredClone(page));
      const out = structuredClone(page);
      if (refused.size) out.blocks = dropRefused(out.blocks);
      const prior = entryOf(id)?.sourceEditedAt;
      if (push.has(k)) {
        // Must differ from the stored value so the engine rewrites the page.
        const real = page.editedAt;
        out.editedAt = real && real !== prior ? real : `${real ?? ""}#sync-${Date.now()}`;
      } else if (hold.has(k)) {
        out.editedAt = prior; // engine sees "unchanged" -> skip (children still walked)
      }
      return out;
    },
    ...(notion.getDatabase ? { getDatabase: (id: string) => notion.getDatabase!(id) } : {}),
  };
}

export async function runSync(o: SyncOptions): Promise<SyncReport> {
  const policy = o.policy ?? "skip";
  const twoWay = !!o.twoWay && o.notion.writable;
  const dry = !!o.dryRun;
  const store = o.store ?? memoryStore();
  const syncStore = o.syncStore ?? memorySyncStore();
  const dside = o.drimeSide ?? makeDrimeSide(o.drime);
  const log = o.onLog ?? (() => {});
  const now = () => new Date().toISOString();

  let map = await store.load();
  const state = normalizeSyncState(await syncStore.load(), o.rootSourceId);
  const plan = await planSync({
    rootSourceId: o.rootSourceId, idMap: map, state, notion: o.notion, drime: dside,
    twoWay, policy, propagateDeletes: o.propagateDeletes, isCancelled: o.isCancelled,
  });

  const report: SyncReport = {
    rootSourceId: o.rootSourceId, dryRun: dry, twoWay, policy,
    created: [], updated: [], pulled: [], unchanged: 0, conflicts: [], drimeChanged: [],
    deleted: { trashedInDrime: [], archivedInNotion: [], reported: [] },
    failures: [], cancelled: false, plan: planSummary(plan),
  };
  const byKey = new Map(plan.pages.map((p) => [noDash(p.sourceId), p] as const));
  const record = (sourceId: string, patch: Partial<SyncPageState>) => {
    const k = noDash(sourceId);
    state.pages[k] = { ...(state.pages[k] ?? {}), ...patch, syncedAt: now() };
  };
  const forgotten = new Set<string>();
  const forget = (sourceId: string) => {
    forgotten.add(noDash(sourceId));
    delete state.pages[noDash(sourceId)];
    for (const k of Object.keys(map)) if (noDash(k) === noDash(sourceId)) delete map[k];
  };
  const snapState = (p: PagePlan): Partial<SyncPageState> => ({
    ...(p.notion.status === "ok" ? { notionHash: p.notion.hash, notionEditedAt: p.notion.editedAt, notionBlocks: p.notion.blocks } : {}),
    ...(p.drime.status === "ok" ? { drimeHash: p.drime.hash, drimeEditedAt: p.drime.editedAt, drimeBlocks: p.drime.blocks } : {}),
  });

  // --- classify + report-only outcomes ----------------------------------
  for (const p of plan.pages) {
    switch (p.action) {
      case "unchanged": report.unchanged++; if (!dry) record(p.sourceId, snapState(p)); break; // adopt (baseline / touched)
      case "conflict": report.conflicts.push(item(p)); break;
      case "drime-changed": report.drimeChanged.push(item(p)); break;
      case "deleted-notion": case "deleted-drime": report.deleted.reported.push(item(p)); break;
      case "deleted-both": report.deleted.reported.push(item(p)); if (!dry && o.propagateDeletes) forget(p.sourceId); break;
      case "error": report.failures.push(item(p)); break;
    }
  }
  const cancelled = () => !!o.isCancelled?.();

  // --- deletions ---------------------------------------------------------
  for (const p of plan.pages) {
    if (p.action !== "trash-drime" && p.action !== "archive-notion") continue;
    if (cancelled()) break;
    if (dry) { (p.action === "trash-drime" ? report.deleted.trashedInDrime : report.deleted.archivedInNotion).push(item(p)); continue; }
    try {
      if (p.action === "trash-drime") { await dside.trash(p.targetId); report.deleted.trashedInDrime.push(item(p)); }
      else { await o.notion.archive!(p.sourceId); report.deleted.archivedInNotion.push(item(p)); }
      forget(p.sourceId);
      log(`${p.action === "trash-drime" ? "🗑 trashed Drime note" : "🗑 archived Notion page"}: ${p.title}`);
    } catch (e: any) { report.failures.push(item(p, `delete failed: ${String(e?.message ?? e).slice(0, 200)}`)); }
  }

  // --- pulls (Drime -> Notion) -------------------------------------------
  for (const p of plan.pages) {
    if (p.action !== "pull-notion") continue;
    if (cancelled()) break;
    if (dry) { report.pulled.push(item(p)); continue; }
    try {
      await o.notion.replace!(p.sourceId, p.drimePage!);
      const back = await o.notion.read(p.sourceId);
      if (back.status !== "ok") throw new Error("page vanished after write");
      record(p.sourceId, {
        notionHash: hashPage(back.page), notionEditedAt: back.editedAt, notionBlocks: countIRBlocks(back.page.blocks),
        drimeHash: p.drime.hash, drimeEditedAt: p.drime.editedAt, drimeBlocks: p.drime.blocks,
      });
      // Keep the ID map's view of Notion current so the engine treats the
      // page as unchanged (and a later `migrate --incremental` does too).
      for (const k of Object.keys(map)) if (noDash(k) === noDash(p.sourceId)) map[k] = { ...map[k], sourceEditedAt: back.editedAt, updatedAt: now() };
      p.notionPage = back.page; // the engine sees the fresh copy (held)
      report.pulled.push(item(p));
      log(`⇠ pulled into Notion: ${p.title}`);
    } catch (e: any) { report.failures.push(item(p, `pull failed: ${String(e?.message ?? e).slice(0, 200)}`)); }
  }
  if (!dry) { await store.save(map); }

  // --- push (Notion -> Drime) via the engine ----------------------------
  const push = new Set<string>(), hold = new Set<string>();
  for (const p of plan.pages) {
    const k = noDash(p.sourceId);
    if (p.action === "push-drime" || p.action === "pending") push.add(k); else hold.add(k);
  }
  const rootKey = noDash(o.rootSourceId);
  const rootPlan = byKey.get(rootKey);
  const rootUsable = !rootPlan || rootPlan.notion.status === "ok";
  const before = new Set(Object.keys(map).map(noDash));
  const fetched = new Map<string, IRPage>();
  if (dry) {
    for (const p of plan.pages) if (p.action === "push-drime" || p.action === "pending") report.updated.push(item(p));
    for (const n of plan.newPages) report.created.push({ sourceId: n.sourceId, title: n.title });
  } else if (rootUsable && !cancelled()) {
    const src = gatingSource(o.notion, map, plan, push, hold, forgotten, fetched);
    // The engine persists progress into the same store (crash-safe resume).
    const res = await migrateTree(src, o.drime, o.rootSourceId, {
      incremental: true, store, maxDepth: o.maxDepth, concurrency: o.concurrency,
      delayMs: o.delayMs, rehostImages: o.rehostImages, isCancelled: o.isCancelled,
      onEvent: (e) => {
        // A held page we refused to serve is not a warning worth printing.
        if (e.type === "warn" && /not synced this run/.test(e.line)) return;
        o.onEvent?.(e);
      },
    });
    map = await store.load();
    report.cancelled = res.cancelled;
    const { idMap: _ignored, ...engine } = res;
    report.engine = engine;
    const failed = new Set(res.failures.map((f) => noDash(f.sourceId)));
    for (const f of res.failures) report.failures.push({ sourceId: f.sourceId, targetId: f.drimeId, title: f.title, reason: f.reason });

    // record pushed + created pages: re-read Drime for the stored hash/time
    for (const [k, entry] of Object.entries(map)) {
      if (entry.kind !== "page" || !entry.done) continue;
      const key = noDash(k);
      const isNew = !before.has(key);
      const pushed = push.has(key);
      if (!isNew && !pushed) continue;
      if (failed.has(key)) continue;
      const np = fetched.get(key);
      if (!np) continue; // not reached this run (cancelled)
      const it: SyncItem = { sourceId: k, targetId: entry.targetId, title: entry.title };
      try {
        const dr = await dside.read(entry.targetId);
        record(k, {
          notionHash: hashPage(np), notionEditedAt: np.editedAt, notionBlocks: countIRBlocks(np.blocks),
          ...(dr.status === "ok" ? { drimeHash: hashPage(dr.page), drimeEditedAt: dr.editedAt, drimeBlocks: countIRBlocks(dr.page.blocks) } : {}),
        });
      } catch { /* recorded next run */ }
      // The engine stored a synthetic editedAt for forced rewrites: restore the real one.
      map[k] = { ...map[k], sourceEditedAt: np.editedAt };
      if (!map[k].sourceEditedAt) delete map[k].sourceEditedAt;
      if (isNew) report.created.push(it);
      else report.updated.push({ ...it, reason: byKey.get(key)?.reason });
    }
    await store.save(map);
  } else if (!rootUsable) {
    log(`root page is ${rootPlan?.notion.status}; nothing pushed`);
  }

  if (cancelled()) report.cancelled = true;
  if (!dry) {
    state.lastSyncAt = now();
    await syncStore.save(state);
  }
  return report;
}

/** One-line human summary of a report (watch mode prints one per cycle). */
export function syncSummaryLine(r: SyncReport): string {
  const parts = [
    `${r.created.length} created`, `${r.updated.length} updated`,
    ...(r.twoWay ? [`${r.pulled.length} pulled`] : []),
    `${r.unchanged} unchanged`,
    ...(r.conflicts.length ? [`${r.conflicts.length} conflict(s)`] : []),
    ...(r.drimeChanged.length ? [`${r.drimeChanged.length} Drime-only edit(s) not pulled`] : []),
    ...(r.deleted.trashedInDrime.length ? [`${r.deleted.trashedInDrime.length} trashed in Drime`] : []),
    ...(r.deleted.archivedInNotion.length ? [`${r.deleted.archivedInNotion.length} archived in Notion`] : []),
    ...(r.deleted.reported.length ? [`${r.deleted.reported.length} deleted (reported)`] : []),
    ...(r.failures.length ? [`${r.failures.length} failed`] : []),
  ];
  return `${r.dryRun ? "(dry run) " : ""}${parts.join(", ")}${r.cancelled ? " [cancelled]" : ""}`;
}
