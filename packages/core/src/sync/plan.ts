/**
 * Sync planning: read both sides of every page in the ID map, detect what
 * changed since the last sync, and decide what to do. Read-only — `diff`
 * prints a plan, `sync` executes it.
 *
 * Change detection (per side):
 *  - with a stored content hash: changed  <=> current hash != stored hash
 *    (timestamps alone never count: a re-save / touch is "unchanged");
 *  - first sync (no stored hash): Drime changed <=> note updated_at is later
 *    than when the engine wrote it (+ a clock-skew slack); Notion changed <=>
 *    editedAt != the ID map's sourceEditedAt, or (none recorded) editedAt is
 *    later than the write, or the text no longer matches the Drime copy.
 *    Otherwise the current state is adopted as the baseline.
 */
import type { IRPage } from "../ir.ts";
import type { IdEntry, IdMap } from "../migrate/state.ts";
import { collectBlocks } from "../migrate/engine.ts";
import { hashPage, countIRBlocks } from "./hash.ts";
import { noDash, type SyncPageState, type SyncState } from "./state.ts";
import type { NotionSide, DrimeSide, SideRead } from "./sides.ts";

export type ConflictPolicy = "skip" | "notion-wins" | "drime-wins" | "newest-wins";
export const CONFLICT_POLICIES: ConflictPolicy[] = ["skip", "notion-wins", "drime-wins", "newest-wins"];

export type SyncAction =
  | "unchanged"       // nothing to do
  | "push-drime"      // write Notion -> Drime
  | "pull-notion"     // write Drime -> Notion (two-way)
  | "conflict"        // both changed and the policy did not pick a side: reported, untouched
  | "drime-changed"   // only Drime changed, but sync is one-way: reported, untouched
  | "trash-drime"     // deleted in Notion -> move the Drime note to trash (--propagate-deletes)
  | "archive-notion"  // deleted in Drime -> archive the Notion page (two-way + --propagate-deletes)
  | "deleted-notion"  // deleted in Notion: reported only
  | "deleted-drime"   // deleted in Drime: reported only
  | "deleted-both"    // gone on both sides: forgotten
  | "pending"         // in the ID map but never finished: the engine completes it
  | "error";          // a side could not be read

export type DecideInput = {
  notionChanged: boolean;
  drimeChanged: boolean;
  notionDeleted?: boolean;
  drimeDeleted?: boolean;
  twoWay: boolean;
  policy: ConflictPolicy;
  propagateDeletes?: boolean;
  notionEditedAt?: string;
  drimeEditedAt?: string;
};

export type Decision = { action: SyncAction; reason: string };

const t = (s?: string) => (s ? Date.parse(s) : NaN);

/** The conflict / direction matrix (pure). */
export function decide(i: DecideInput): Decision {
  if (i.notionDeleted && i.drimeDeleted) return { action: "deleted-both", reason: "gone on both sides" };
  if (i.notionDeleted) {
    if (!i.propagateDeletes) return { action: "deleted-notion", reason: "deleted in Notion (use --propagate-deletes to trash the Drime note)" };
    if (i.drimeChanged && i.policy !== "notion-wins") return { action: "conflict", reason: "deleted in Notion but edited in Drime" };
    return { action: "trash-drime", reason: "deleted in Notion" };
  }
  if (i.drimeDeleted) {
    if (!i.twoWay || !i.propagateDeletes) return { action: "deleted-drime", reason: i.twoWay ? "deleted in Drime (use --propagate-deletes to archive the Notion page)" : "deleted in Drime (one-way sync: Notion page kept)" };
    if (i.notionChanged && i.policy !== "drime-wins") return { action: "conflict", reason: "deleted in Drime but edited in Notion" };
    return { action: "archive-notion", reason: "deleted in Drime" };
  }
  if (i.notionChanged && i.drimeChanged) {
    const drimeWins = (why: string): Decision => i.twoWay
      ? { action: "pull-notion", reason: why }
      : { action: "conflict", reason: `${why}, but sync is one-way (add --two-way)` };
    switch (i.policy) {
      case "notion-wins": return { action: "push-drime", reason: "both changed; notion-wins" };
      case "drime-wins": return drimeWins("both changed; drime-wins");
      case "newest-wins": {
        const n = t(i.notionEditedAt), d = t(i.drimeEditedAt);
        if (Number.isNaN(n) || Number.isNaN(d) || n === d) return { action: "conflict", reason: "both changed; newest-wins could not order the edits" };
        return n > d ? { action: "push-drime", reason: "both changed; Notion edit is newer" } : drimeWins("both changed; Drime edit is newer");
      }
      default: return { action: "conflict", reason: "changed on both sides" };
    }
  }
  if (i.notionChanged) return { action: "push-drime", reason: "changed in Notion" };
  if (i.drimeChanged) return i.twoWay
    ? { action: "pull-notion", reason: "changed in Drime" }
    : { action: "drime-changed", reason: "changed in Drime (one-way sync: not pulled; add --two-way)" };
  return { action: "unchanged", reason: "" };
}

export type SideSnapshot = { status: "ok" | "deleted" | "error"; hash?: string; editedAt?: string; blocks?: number; reason?: string };

export type PagePlan = {
  sourceId: string;          // key as stored in the ID map
  targetId: string;          // Drime note id
  title: string;
  action: SyncAction;
  reason: string;
  notion: SideSnapshot;
  drime: SideSnapshot;
  notionChanged: boolean;
  drimeChanged: boolean;
  /** Block-count change since the last sync (when known). */
  notionDelta?: number;
  drimeDelta?: number;
  /** Fetched content (not serialized in reports). */
  notionPage?: IRPage;
  drimePage?: IRPage;
};

export type NewPage = { sourceId: string; title: string; parentSourceId: string; blocks?: number };

export type SyncPlan = {
  rootSourceId: string;
  rootMapped: boolean;
  pages: PagePlan[];
  newPages: NewPage[];
};

export type PlanOptions = {
  rootSourceId: string;
  idMap: IdMap;
  state: SyncState;
  notion: NotionSide;
  drime: DrimeSide;
  twoWay?: boolean;
  policy?: ConflictPolicy;
  propagateDeletes?: boolean;
  /** Recursively read new (unmapped) Notion sub-pages to list them (diff). */
  discoverDeep?: boolean;
  maxDepth?: number;
  /** Slack for the first-sync Drime heuristic (ms); default 120s. */
  skewMs?: number;
  isCancelled?: () => boolean;
  onPage?: (p: PagePlan) => void;
};

const snap = (r: SideRead | undefined, err?: string): SideSnapshot => {
  if (err !== undefined) return { status: "error", reason: err };
  if (!r || r.status === "deleted") return { status: "deleted", reason: r?.reason };
  return { status: "ok", hash: hashPage(r.page), editedAt: r.editedAt, blocks: countIRBlocks(r.page.blocks) };
};

/** Cross-system comparable text (title + body text, sub-page links excluded,
 *  whitespace collapsed). Only used for the first-sync baseline. */
export function looseText(p: IRPage): string {
  const out: string[] = [p.title ?? ""];
  const walk = (bs: IRPage["blocks"]) => {
    for (const b of bs ?? []) {
      if (b.type === "child_page" || b.type === "child_database") continue;
      out.push((b.text ?? []).map((r) => r.text).join(""));
      for (const row of b.tableRows ?? []) for (const c of row) out.push(c.map((r) => r.text).join(""));
      if (b.children) walk(b.children);
    }
  };
  walk(p.blocks);
  return out.join(" ").replace(/\s+/g, " ").trim();
}

function sideChanged(cur: SideSnapshot, storedHash: string | undefined, baseline: () => boolean): boolean {
  if (cur.status !== "ok") return false;
  if (storedHash) return cur.hash !== storedHash;
  return baseline();
}

export async function planSync(o: PlanOptions): Promise<SyncPlan> {
  const policy = o.policy ?? "skip";
  const twoWay = !!o.twoWay && o.notion.writable;
  const skew = o.skewMs ?? 120_000;
  const mapped = new Set(Object.keys(o.idMap).map(noDash));
  const entries = Object.entries(o.idMap).filter(([, e]) => e.kind === "page" && e.targetId) as [string, IdEntry][];
  const pages: PagePlan[] = [];
  const newPages: NewPage[] = [];
  const queuedNew = new Set<string>();
  const unmappedChildren = (p: IRPage, parent: string) => {
    for (const cb of collectBlocks(p.blocks, "child_page")) {
      const sid = cb.sourceId;
      if (!sid || mapped.has(noDash(sid)) || queuedNew.has(noDash(sid))) continue;
      queuedNew.add(noDash(sid));
      newPages.push({ sourceId: sid, title: (cb.text ?? []).map((r) => r.text).join("").trim() || "Untitled", parentSourceId: parent });
    }
  };

  for (const [sourceId, entry] of entries) {
    if (o.isCancelled?.()) break;
    const prior: SyncPageState | undefined = o.state.pages[noDash(sourceId)];
    let nr: SideRead | undefined, dr: SideRead | undefined, nErr: string | undefined, dErr: string | undefined;
    try { nr = await o.notion.read(sourceId); } catch (e: any) { nErr = String(e?.message ?? e).slice(0, 200); }
    try { dr = await o.drime.read(entry.targetId); } catch (e: any) { dErr = String(e?.message ?? e).slice(0, 200); }
    const notion = snap(nr, nErr), drime = snap(dr, dErr);
    const notionPage = nr?.status === "ok" ? nr.page : undefined;
    const drimePage = dr?.status === "ok" ? dr.page : undefined;
    const title = notionPage?.title || entry.title || drimePage?.title || "Untitled";

    const drimeChanged = sideChanged(drime, prior?.drimeHash, () =>
      !!(entry.done && drime.editedAt && entry.updatedAt && t(drime.editedAt) > t(entry.updatedAt) + skew));
    const notionChanged = sideChanged(notion, prior?.notionHash, () => {
      if (notion.editedAt && entry.sourceEditedAt) return notion.editedAt !== entry.sourceEditedAt;
      // The migrate source recorded no edit time: edited after the write, or
      // (when Drime looks untouched) its text no longer matches the Drime copy.
      if (notion.editedAt && entry.updatedAt && t(notion.editedAt) > t(entry.updatedAt) + skew) return true;
      return !drimeChanged && !!notionPage && !!drimePage && looseText(notionPage) !== looseText(drimePage);
    });

    let d: Decision;
    if (nErr || dErr) d = { action: "error", reason: (nErr ? `notion: ${nErr}` : `drime: ${dErr}`) };
    else if (!entry.done && notion.status === "ok" && drime.status === "ok") d = { action: "pending", reason: "unfinished in the ID map; the engine completes it" };
    else d = decide({
      notionChanged, drimeChanged, twoWay, policy, propagateDeletes: o.propagateDeletes,
      notionDeleted: notion.status === "deleted", drimeDeleted: drime.status === "deleted",
      notionEditedAt: notion.editedAt, drimeEditedAt: drime.editedAt,
    });

    const plan: PagePlan = {
      sourceId, targetId: entry.targetId, title, action: d.action, reason: d.reason,
      notion, drime, notionChanged, drimeChanged,
      ...(prior?.notionBlocks !== undefined && notion.blocks !== undefined ? { notionDelta: notion.blocks - prior.notionBlocks } : {}),
      ...(prior?.drimeBlocks !== undefined && drime.blocks !== undefined ? { drimeDelta: drime.blocks - prior.drimeBlocks } : {}),
      notionPage, drimePage,
    };
    pages.push(plan);
    o.onPage?.(plan);
    if (notionPage) unmappedChildren(notionPage, sourceId);
  }

  // Optionally read new sub-pages (and their new sub-pages) so `diff` can list
  // the whole new subtree. `sync` lets the engine discover them instead.
  if (o.discoverDeep) {
    const maxDepth = o.maxDepth ?? 8;
    const depthOf = new Map<string, number>();
    for (let i = 0; i < newPages.length; i++) {
      if (o.isCancelled?.()) break;
      const np = newPages[i];
      const depth = (depthOf.get(noDash(np.parentSourceId)) ?? 0) + 1;
      depthOf.set(noDash(np.sourceId), depth);
      try {
        const r = await o.notion.read(np.sourceId);
        if (r.status !== "ok") continue;
        np.title = r.page.title || np.title;
        np.blocks = countIRBlocks(r.page.blocks);
        if (depth < maxDepth) unmappedChildren(r.page, np.sourceId);
      } catch { /* listed with what we know */ }
    }
  }

  return { rootSourceId: o.rootSourceId, rootMapped: mapped.has(noDash(o.rootSourceId)), pages, newPages };
}

/** Serializable view of a plan (drops fetched page bodies). */
export function planSummary(plan: SyncPlan) {
  const strip = (p: PagePlan) => {
    const { notionPage, drimePage, ...rest } = p;
    return rest;
  };
  const by = (a: SyncAction[]) => plan.pages.filter((p) => a.includes(p.action)).map(strip);
  return {
    root: plan.rootSourceId,
    rootMapped: plan.rootMapped,
    new: plan.newPages,
    notionChanged: by(["push-drime"]),
    drimeChanged: by(["pull-notion", "drime-changed"]),
    conflicts: by(["conflict"]),
    deleted: by(["trash-drime", "archive-notion", "deleted-notion", "deleted-drime", "deleted-both"]),
    pending: by(["pending"]),
    errors: by(["error"]),
    unchanged: plan.pages.filter((p) => p.action === "unchanged").length,
  };
}
