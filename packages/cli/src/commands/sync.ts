/**
 * `drime-notion sync` — incremental Notion -> Drime sync (and, with
 * --two-way, Drime -> Notion), with conflict detection, deletion handling
 * and a watch mode. State: the migrate ID map (.drime-notion/manifests/...)
 * plus sync metadata (.drime-notion/sync/...).
 */
import {
  NotionClient, NotionPublicSource, notionIdFrom,
  officialNotionSide, publicNotionSide, runSync, syncSummaryLine, watchLoop,
  manifestPathFor, syncStatePath, normalizeSyncState, CONFLICT_POLICIES,
  type NotionSide, type ConflictPolicy, type SyncStateStore, type SyncState, type SyncReport, type SyncItem,
} from "../../../core/src/index.ts";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileStore } from "../migrate.ts";
import { arg, has, DRY, JSON_OUT, emit, info, drimeClient, recordRun, progressBar, type Command } from "../context.ts";

/** JSON file store for sync metadata (atomic write). */
export function syncFileStore(path: string, rootSourceId?: string): SyncStateStore {
  return {
    async load(): Promise<SyncState> {
      try { return normalizeSyncState(JSON.parse(readFileSync(path, "utf8")), rootSourceId); } catch { return normalizeSyncState({}, rootSourceId); }
    },
    async save(s: SyncState): Promise<void> {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(s, null, 2));
      renameSync(`${path}.tmp`, path);
    },
  };
}

export type SyncTarget = { side: NotionSide; rootId: string; official: boolean; manifestPath: string; statePath: string };

/** Resolve --url / --from notion --page into a Notion side + state paths
 *  (same root-id + manifest convention as `migrate`). */
export function resolveTarget(cmd: string): SyncTarget {
  const u = arg(["--url", "--page", "--id"]);
  if (!u) throw new Error(`${cmd}: --url <published notion page>  OR  --from notion --page <notion page id>`);
  const from = arg(["--from"]);
  const official = from === "notion" || (!/^https?:\/\//i.test(u) && !!process.env.NOTION_TOKEN);
  const ws = drimeClient().workspaceId;
  let side: NotionSide, rootId: string;
  if (official) {
    if (!process.env.NOTION_TOKEN) throw new Error(`${cmd} --from notion needs NOTION_TOKEN.`);
    side = officialNotionSide(new NotionClient({ token: process.env.NOTION_TOKEN, version: process.env.NOTION_VERSION }));
    rootId = (/^https?:/i.test(u) ? notionIdFrom(u) : u).replace(/-/g, "").trim();
  } else {
    const ps = new NotionPublicSource(u);
    side = publicNotionSide(ps);
    rootId = ps.pageId;
  }
  return { side, rootId, official, manifestPath: arg(["--manifest"]) ?? manifestPathFor(rootId, ws), statePath: arg(["--state"]) ?? syncStatePath(rootId, ws) };
}

export function policyArg(): ConflictPolicy {
  const p = (arg(["--on-conflict"]) ?? "skip") as ConflictPolicy;
  if (!CONFLICT_POLICIES.includes(p)) throw new Error(`--on-conflict must be one of ${CONFLICT_POLICIES.join(", ")}`);
  return p;
}

const lines = (label: string, xs: SyncItem[]) => xs.map((x) => `  ${label} ${x.title}${x.reason ? `  — ${x.reason}` : ""}\n`).join("");

function humanReport(r: SyncReport, manifest: string, state: string): string {
  return `${r.dryRun ? "(dry run) " : "✓ "}sync: ${syncSummaryLine(r)}\n`
    + lines("+", r.created) + lines("↻", r.updated) + lines("⇠", r.pulled)
    + lines("⚠ conflict:", r.conflicts) + lines("✎ Drime-only edit:", r.drimeChanged)
    + lines("🗑", [...r.deleted.trashedInDrime, ...r.deleted.archivedInNotion]) + lines("✗ deleted:", r.deleted.reported)
    + lines("✗ failed:", r.failures)
    + (r.dryRun ? "" : `  id map: ${manifest}\n  sync state: ${state}\n`);
}

async function cmdSync() {
  const policy = policyArg();
  const t = resolveTarget("sync");
  const twoWay = has("--two-way");
  if (twoWay && !t.official) throw new Error("sync --two-way needs the official API (--from notion --page <id>, NOTION_TOKEN); a published page is read-only.");
  if (policy === "drime-wins" && !twoWay) info("note: --on-conflict drime-wins only pulls with --two-way; conflicts will be reported instead.");
  const drime = drimeClient();
  const watch = has("--watch");
  const intervalS = Number(arg(["--interval"]) ?? 300);
  const maxCyclesArg = arg(["--max-cycles"]);
  const maxCycles = maxCyclesArg !== undefined ? Number(maxCyclesArg) : (watch ? undefined : 1);
  if (!Number.isFinite(intervalS) || intervalS < 0) throw new Error("--interval <seconds> must be >= 0");

  // SIGINT: finish the current page, then exit. A second Ctrl-C exits now.
  let stop = false;
  const onSig = () => {
    if (stop) process.exit(130);
    stop = true;
    info("\n… stopping after the current page (Ctrl-C again to abort)");
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  const store = fileStore(t.manifestPath);
  const syncStore = syncFileStore(t.statePath, t.rootId);
  const reports: SyncReport[] = [];
  const once = async (): Promise<SyncReport> => {
    const bar = progressBar();
    const t0 = Date.now();
    const r = await runSync({
      rootSourceId: t.rootId, notion: t.side, drime, store, syncStore,
      twoWay, policy, propagateDeletes: has("--propagate-deletes"), dryRun: DRY,
      maxDepth: arg(["--depth"]) ? Number(arg(["--depth"])) : undefined,
      concurrency: Number(arg(["--concurrency", "-c"]) ?? 1),
      isCancelled: () => stop,
      onLog: (l) => { bar.clear(); info(`  ${l}`); },
      onEvent: (e) => {
        if (e.type === "progress") { bar.update(e.done, e.discovered); return; }
        bar.clear();
        if (e.type === "page" && e.action !== "skip") info(`  ${e.action === "create" ? "•" : "↻"} ${e.title}`);
        else if (e.type === "warn") info(`  ⚠ ${e.line}`);
      },
    });
    bar.clear();
    recordRun({ cmd: "sync", root: t.rootId, dryRun: DRY, twoWay, policy, created: r.created.length, updated: r.updated.length, pulled: r.pulled.length, unchanged: r.unchanged, conflicts: r.conflicts.length, failures: r.failures.length, ms: Date.now() - t0 });
    return r;
  };

  try {
    if (!watch) {
      const r = await once();
      emit({ ...r, manifest: t.manifestPath, state: t.statePath }, humanReport(r, t.manifestPath, t.statePath));
      if (r.conflicts.length || r.failures.length) process.exitCode = 2;
      return;
    }
    info(`watching every ~${intervalS}s (Ctrl-C to stop)…`);
    const res = await watchLoop({
      intervalMs: intervalS * 1000, maxCycles, isStopped: () => stop,
      cycle: () => once(),
      onCycle: (n, r) => {
        reports.push(r);
        const line = `[${new Date().toISOString()}] cycle ${n}: ${syncSummaryLine(r)}`;
        if (JSON_OUT) process.stdout.write(JSON.stringify({ cycle: n, at: new Date().toISOString(), summary: syncSummaryLine(r), created: r.created.length, updated: r.updated.length, pulled: r.pulled.length, unchanged: r.unchanged, conflicts: r.conflicts.length, failures: r.failures.length }) + "\n");
        else process.stdout.write(line + "\n");
      },
      onError: (n, e: any) => info(`[${new Date().toISOString()}] cycle ${n} failed: ${e?.message ?? e}`),
    });
    info(`watch ended after ${res.cycles} cycle(s)${res.stopped ? " (stopped)" : ""}`);
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
  }
}

export const command: Command = {
  name: "sync",
  summary: "incremental Notion -> Drime sync (--two-way, --watch, conflicts, deletes)",
  usage: "drime-notion sync --url <published page> | --from notion --page <id>  [--two-way] [--on-conflict skip|notion-wins|drime-wins|newest-wins] [--propagate-deletes] [--dry-run] [--json] [--watch --interval 300 [--max-cycles N]]",
  run: cmdSync,
};
