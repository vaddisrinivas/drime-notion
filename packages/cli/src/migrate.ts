/**
 * Node shell over core's migration engine: a file-backed StateStore (the
 * shared ID map / manifest) plus re-exports kept for older imports.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  migrateTree as coreMigrateTree, normalizeIdMap,
  type StateStore, type IdMap, type MigrateOptions, type MigrateResult, type TreeSource, type DrimeClient,
} from "../../core/src/index.ts";

export { rehostBodyImages, type TreeSource, type MigrateResult } from "../../core/src/index.ts";

/** JSON file store. Writes atomically (tmp + rename) so a crash mid-save
 *  never leaves a truncated manifest. Reads the v0 manifest shape too. */
export function fileStore(path: string): StateStore {
  return {
    async load(): Promise<IdMap> {
      try { return normalizeIdMap(JSON.parse(readFileSync(path, "utf8"))); } catch { return {}; }
    },
    async save(map: IdMap): Promise<void> {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(map, null, 2));
      renameSync(tmp, path);
    },
  };
}

/** Back-compat wrapper: `manifestPath` -> fileStore, `log` -> event lines. */
export async function migrateTree(
  source: TreeSource,
  drime: DrimeClient,
  rootSourceId: string,
  opts: MigrateOptions & { manifestPath?: string; log?: (line: string) => void } = {},
): Promise<MigrateResult> {
  const { manifestPath, log, ...rest } = opts;
  const store = rest.store ?? (manifestPath ? fileStore(manifestPath) : undefined);
  const onEvent = rest.onEvent ?? (log ? (e: any) => {
    const pad = "  ".repeat(e.depth ?? 0);
    if (e.type === "page") log(`${pad}${e.action === "skip" ? "=" : "•"} ${e.title}`);
    else if (e.type === "database") log(`${pad}  ↳ database "${e.title}": ${e.rows} rows (${e.rowBodies} with bodies)`);
    else if (e.type === "log") log(`${pad}  ${e.line}`);
    else if (e.type === "warn") log(`${pad}  ⚠ ${e.line}`);
  } : undefined);
  return coreMigrateTree(source, drime, rootSourceId, { ...rest, store, onEvent });
}
