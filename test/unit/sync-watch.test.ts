// Watch loop: max-cycles, stop during sleep/cycle, errors don't kill it, jitter bounds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { watchLoop, jittered, stoppableSleep } from "../../packages/core/src/index.ts";

const noSleep = async () => {};

test("runs exactly maxCycles with jittered sleeps between (not after the last)", async () => {
  const seen: number[] = [];
  let r = 0;
  const rnds = [0, 1, 0.5];
  const res = await watchLoop({
    intervalMs: 1000, jitter: 0.2, maxCycles: 3, isStopped: () => false,
    cycle: async (n) => n * 10, onCycle: (n, v) => seen.push(v), sleep: noSleep, random: () => rnds[r++],
  });
  assert.equal(res.cycles, 3);
  assert.deepEqual(seen, [10, 20, 30]);
  assert.deepEqual(res.sleeps, [800, 1200]);
  assert.equal(res.stopped, false);
});

test("stop requested during a cycle: the cycle finishes, no further cycle", async () => {
  let stop = false;
  const done: number[] = [];
  const res = await watchLoop({
    intervalMs: 10, isStopped: () => stop, sleep: noSleep,
    cycle: async (n) => { stop = true; await new Promise((r) => setTimeout(r, 5)); done.push(n); return n; },
  });
  assert.deepEqual(done, [1]);
  assert.equal(res.cycles, 1);
  assert.equal(res.stopped, true);
});

test("stop during the sleep wakes the real sleeper early", async () => {
  let stop = false;
  const t0 = Date.now();
  setTimeout(() => { stop = true; }, 30);
  const res = await watchLoop({ intervalMs: 60_000, isStopped: () => stop, cycle: async () => 1, sleep: (ms, s) => stoppableSleep(ms, s, 10) });
  assert.equal(res.cycles, 1);
  assert.ok(Date.now() - t0 < 2000, "did not wait out the interval");
});

test("a failing cycle is reported and the loop continues", async () => {
  const errs: number[] = [];
  const res = await watchLoop({
    intervalMs: 0, maxCycles: 3, isStopped: () => false, sleep: noSleep,
    cycle: async (n) => { if (n === 2) throw new Error("boom"); return n; },
    onError: (n) => errs.push(n),
  });
  assert.equal(res.cycles, 3);
  assert.equal(res.errors, 1);
  assert.deepEqual(errs, [2]);
});

test("jitter stays within ±jitter", () => {
  for (const rnd of [0, 0.25, 0.5, 0.99]) {
    const v = jittered(300_000, 0.1, rnd);
    assert.ok(v >= 270_000 && v <= 330_000, String(v));
  }
  assert.equal(jittered(1000, 0, 0.9), 1000);
});
