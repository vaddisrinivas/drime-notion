/**
 * `drime-notion diff` — read-only: what a `sync` would do. Lists pages that
 * are new in Notion, changed in Notion, changed in Drime, conflicting, or
 * deleted, with block counts / deltas since the last sync.
 */
import {
  DrimeClient, drimeSide, planSync, planSummary, normalizeIdMap, normalizeSyncState,
  type PagePlan, type SyncPlan,
} from "../../../core/src/index.ts";
import { readFileSync, existsSync } from "node:fs";
import { has, arg, emit, drimeClient, type Command } from "../context.ts";
import { resolveTarget, policyArg } from "./sync.ts";

const sign = (n: number | undefined) => (n === undefined ? "" : n > 0 ? `+${n}` : String(n));
const blocks = (p: PagePlan) => {
  const n = p.notion.blocks !== undefined ? `notion ${p.notion.blocks}${p.notionDelta ? ` (${sign(p.notionDelta)})` : ""}` : "";
  const d = p.drime.blocks !== undefined ? `drime ${p.drime.blocks}${p.drimeDelta ? ` (${sign(p.drimeDelta)})` : ""}` : "";
  return [n, d].filter(Boolean).join(", ");
};

/** Human rendering of a plan (exported for tests). */
export function renderDiff(plan: SyncPlan): string {
  const s = planSummary(plan);
  const out: string[] = [];
  const row = (tag: string, p: PagePlan) => out.push(`  ${tag.padEnd(10)} ${p.title}  [${blocks(p)}]${p.reason ? `  — ${p.reason}` : ""}`);
  if (!plan.rootMapped) out.push(`  (root not migrated yet — a sync would migrate the whole tree)`);
  for (const n of s.new) out.push(`  ${"new".padEnd(10)} ${n.title}${n.blocks !== undefined ? `  [notion ${n.blocks}]` : ""}`);
  for (const p of plan.pages) {
    if (p.action === "push-drime") row("notion", p);
    else if (p.action === "pull-notion" || p.action === "drime-changed") row("drime", p);
    else if (p.action === "conflict") row("conflict", p);
    else if (p.action.startsWith("deleted") || p.action === "trash-drime" || p.action === "archive-notion") row("deleted", p);
    else if (p.action === "pending") row("pending", p);
    else if (p.action === "error") row("error", p);
  }
  const counts = `${s.new.length} new, ${s.notionChanged.length} changed in Notion, ${s.drimeChanged.length} changed in Drime, ${s.conflicts.length} conflicting, ${s.deleted.length} deleted, ${s.unchanged} unchanged`;
  return `diff: ${counts}\n${out.join("\n")}${out.length ? "\n" : ""}`;
}

async function cmdDiff() {
  const t = resolveTarget("diff");
  const drime: DrimeClient = drimeClient();
  const idMap = existsSync(t.manifestPath) ? normalizeIdMap(JSON.parse(readFileSync(t.manifestPath, "utf8"))) : {};
  const state = normalizeSyncState(existsSync(t.statePath) ? JSON.parse(readFileSync(t.statePath, "utf8")) : {}, t.rootId);
  const plan = await planSync({
    rootSourceId: t.rootId, idMap, state, notion: t.side, drime: drimeSide(drime),
    twoWay: has("--two-way"), policy: policyArg(), propagateDeletes: has("--propagate-deletes"),
    discoverDeep: true, maxDepth: arg(["--depth"]) ? Number(arg(["--depth"])) : undefined,
  });
  emit({ ...planSummary(plan), manifest: t.manifestPath, state: t.statePath }, renderDiff(plan));
}

export const command: Command = {
  name: "diff",
  summary: "read-only: pages new / changed (either side) / conflicting / deleted since last sync",
  usage: "drime-notion diff --url <published page> | --from notion --page <id>  [--two-way] [--json]",
  run: cmdDiff,
};
