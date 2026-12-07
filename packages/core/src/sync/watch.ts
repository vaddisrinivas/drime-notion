/**
 * Watch loop: run a cycle, sleep a jittered interval, repeat — until stopped
 * (e.g. SIGINT) or `maxCycles` is reached. A stop request never interrupts a
 * running cycle (the cycle itself checks the same flag between pages); it only
 * cuts the sleep short. A failing cycle is reported and the loop continues.
 */

export type WatchOptions<R> = {
  cycle: (n: number) => Promise<R>;
  intervalMs: number;
  /** Fraction of the interval added/subtracted at random; default 0.1. */
  jitter?: number;
  maxCycles?: number;
  isStopped: () => boolean;
  onCycle?: (n: number, result: R) => void;
  onError?: (n: number, error: unknown) => void;
  /** Injected for tests. Must resolve early when isStopped() turns true. */
  sleep?: (ms: number, isStopped: () => boolean) => Promise<void>;
  random?: () => number;
};

export type WatchResult = { cycles: number; errors: number; stopped: boolean; sleeps: number[] };

/** Interruptible sleep: wakes at least every `tickMs` to check isStopped. */
export async function stoppableSleep(ms: number, isStopped: () => boolean, tickMs = 250): Promise<void> {
  const end = Date.now() + ms;
  while (!isStopped()) {
    const left = end - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(left, tickMs)));
  }
}

export function jittered(intervalMs: number, jitter: number, rnd: number): number {
  const j = Math.max(0, Math.min(1, jitter));
  return Math.max(0, Math.round(intervalMs * (1 + j * (2 * rnd - 1))));
}

export async function watchLoop<R>(o: WatchOptions<R>): Promise<WatchResult> {
  const sleep = o.sleep ?? stoppableSleep;
  const rnd = o.random ?? Math.random;
  const sleeps: number[] = [];
  let cycles = 0, errors = 0;
  while (!o.isStopped()) {
    cycles++;
    try { const r = await o.cycle(cycles); o.onCycle?.(cycles, r); }
    catch (e) { errors++; o.onError?.(cycles, e); }
    if (o.maxCycles !== undefined && cycles >= o.maxCycles) break;
    if (o.isStopped()) break;
    const ms = jittered(o.intervalMs, o.jitter ?? 0.1, rnd());
    sleeps.push(ms);
    await sleep(ms, o.isStopped);
  }
  return { cycles, errors, stopped: o.isStopped(), sleeps };
}
