/**
 * Migration state: a persistent map from SOURCE ids (Notion page / database /
 * row ids) to TARGET ids (Drime note / database / row ids). It is the single
 * ID map every command shares: `migrate` resumes from it, `rollback` undoes
 * from it, `sync` diffs against it, and relation columns resolve through it.
 *
 * Storage is pluggable (StateStore) so the same engine runs in Node (file),
 * the extension (chrome.storage) and tests (memory).
 */

export type IdKind = "page" | "database" | "row";

export type IdEntry = {
  kind: IdKind;
  targetId: string;        // Drime note id / database id / row id
  title: string;
  done: boolean;           // fully written (body included)
  parentSourceId?: string; // page: parent page; row: owning database
  dbId?: string;           // row: the Drime database id it lives in
  viewId?: string;         // database: its default Drime view id
  sourceEditedAt?: string; // source last-edited time when last written
  blocksOut?: number;      // blocks verified stored in the target
  updatedAt: string;       // when this entry last changed (ISO)
  error?: string;          // last write error, if any
};

export type IdMap = Record<string, IdEntry>;

export interface StateStore {
  load(): Promise<IdMap>;
  save(map: IdMap): Promise<void>;
}

/** Upgrade the v0 manifest shape ({drimeId,title,done}) in place. */
export function normalizeIdMap(raw: any): IdMap {
  const out: IdMap = {};
  for (const [k, v] of Object.entries(raw ?? {}) as [string, any][]) {
    if (!v || typeof v !== "object") continue;
    out[k] = {
      kind: v.kind ?? "page",
      targetId: v.targetId ?? v.drimeId,
      title: v.title ?? "",
      done: !!v.done,
      updatedAt: v.updatedAt ?? new Date(0).toISOString(),
      ...(v.parentSourceId ? { parentSourceId: v.parentSourceId } : {}),
      ...(v.dbId ? { dbId: v.dbId } : {}),
      ...(v.viewId ? { viewId: v.viewId } : {}),
      ...(v.sourceEditedAt ? { sourceEditedAt: v.sourceEditedAt } : {}),
      ...(v.blocksOut !== undefined ? { blocksOut: v.blocksOut } : {}),
      ...(v.error ? { error: v.error } : {}),
    };
    if (!out[k].targetId) delete out[k];
  }
  return out;
}

export function memoryStore(initial: IdMap = {}): StateStore & { data: IdMap } {
  const s = {
    data: structuredClone(initial),
    async load() { return structuredClone(s.data); },
    async save(map: IdMap) { s.data = structuredClone(map); },
  };
  return s;
}

/** Look up the target id for a source id (any kind). */
export function targetOf(map: IdMap, sourceId: string): string | undefined {
  return map[sourceId]?.targetId ?? map[sourceId.replace(/-/g, "")]?.targetId;
}
