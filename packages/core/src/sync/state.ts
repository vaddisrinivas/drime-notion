/**
 * Sync metadata, kept beside (not inside) the migration ID map: for every
 * synced page, what each side looked like the last time the two agreed.
 * Change detection compares the current content hash against these; edit
 * times are kept for reporting, newest-wins, and the first-sync baseline.
 *
 * CLI location: .drime-notion/sync/<rootIdNoDashes>-ws<workspace>.json
 */

export type SyncPageState = {
  notionHash?: string;
  drimeHash?: string;
  notionEditedAt?: string;  // Notion last_edited_time at last sync
  drimeEditedAt?: string;   // Drime note updated_at at last sync
  notionBlocks?: number;
  drimeBlocks?: number;
  syncedAt: string;
};

export type SyncState = {
  version: 1;
  rootSourceId?: string;
  lastSyncAt?: string;
  pages: Record<string, SyncPageState>;
};

export interface SyncStateStore {
  load(): Promise<SyncState>;
  save(s: SyncState): Promise<void>;
}

export function emptySyncState(rootSourceId?: string): SyncState {
  return { version: 1, ...(rootSourceId ? { rootSourceId } : {}), pages: {} };
}

/** Accept anything (missing / corrupt file) and return a valid state. */
export function normalizeSyncState(raw: any, rootSourceId?: string): SyncState {
  const s = emptySyncState(raw?.rootSourceId ?? rootSourceId);
  if (raw?.lastSyncAt) s.lastSyncAt = String(raw.lastSyncAt);
  for (const [k, v] of Object.entries(raw?.pages ?? {}) as [string, any][]) {
    if (v && typeof v === "object") s.pages[noDash(k)] = { ...v, syncedAt: v.syncedAt ?? new Date(0).toISOString() };
  }
  return s;
}

export function memorySyncStore(initial?: SyncState): SyncStateStore & { data: SyncState } {
  const s = {
    data: structuredClone(initial ?? emptySyncState()),
    async load() { return structuredClone(s.data); },
    async save(v: SyncState) { s.data = structuredClone(v); },
  };
  return s;
}

export const noDash = (id: string) => id.replace(/-/g, "");

/** Relative path of the sync-state file for a root (CLI convention). */
export function syncStatePath(rootSourceId: string, workspaceId: number | string = 0): string {
  return `.drime-notion/sync/${noDash(rootSourceId)}-ws${workspaceId}.json`;
}

/** Relative path of the migration ID map for a root (same as `migrate`). */
export function manifestPathFor(rootSourceId: string, workspaceId: number | string = 0): string {
  return `.drime-notion/manifests/${noDash(rootSourceId)}-ws${workspaceId}.json`;
}
