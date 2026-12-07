/// <reference types="chrome" />
/**
 * chrome.storage.local-backed StateStore for core's migrateTree, so a tree
 * migration that was cancelled (or whose worker died) resumes on the next run
 * instead of creating duplicate notes. One key per (workspace, root source id).
 */
import { normalizeIdMap, type IdMap, type StateStore } from "@drime-notion/core";

export const STATE_PREFIX = "migrate-state:";

export function stateKey(workspaceId: number, rootSourceId: string): string {
  return `${STATE_PREFIX}${workspaceId || 0}:${rootSourceId.replace(/-/g, "").toLowerCase()}`;
}

/** Minimal surface of chrome.storage.local (so the store is unit-testable). */
export type KV = {
  get(keys: string | string[]): Promise<Record<string, any>>;
  set(items: Record<string, any>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
};

export function chromeStore(key: string, kv: KV = chrome.storage.local as unknown as KV): StateStore & { clear(): Promise<void> } {
  return {
    async load(): Promise<IdMap> {
      const r = await kv.get(key);
      return normalizeIdMap(r?.[key]?.map ?? {});
    },
    async save(map: IdMap): Promise<void> {
      await kv.set({ [key]: { map, savedAt: new Date().toISOString() } });
    },
    async clear(): Promise<void> { await kv.remove(key); },
  };
}

/**
 * Stop persisting once the user cancelled. Works around a core gap: a cancel
 * that lands while core's hydrateRowBodies is loading row bodies throws a plain
 * Error("cancelled"), which migrateTree treats as "db failed", then finishes
 * the page and marks it done WITHOUT its database — so a resume would skip it.
 * Freezing the saved map at the moment of cancel keeps that page "not done",
 * and the next run resumes it (database included).
 */
export function freezeOnCancel(store: StateStore, isCancelled: () => boolean): StateStore {
  return {
    load: () => store.load(),
    save: (map) => (isCancelled() ? Promise.resolve() : store.save(map)),
  };
}

/** Summary of saved progress for a root (shown on the job page). */
export async function savedProgress(key: string, kv: KV = chrome.storage.local as unknown as KV): Promise<{ entries: number; done: number; savedAt?: string }> {
  const r = (await kv.get(key))?.[key];
  const map = normalizeIdMap(r?.map ?? {});
  const vals = Object.values(map);
  return { entries: vals.length, done: vals.filter((e) => e.done).length, savedAt: r?.savedAt };
}
