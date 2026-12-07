// The sync decision matrix (direction, conflicts, policies, deletions).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type DecideInput, type ConflictPolicy } from "../../packages/core/src/index.ts";

const d = (p: Partial<DecideInput>) => decide({ notionChanged: false, drimeChanged: false, twoWay: true, policy: "skip", ...p }).action;
const OLD = "2026-01-01T00:00:00.000Z", NEW = "2026-01-02T00:00:00.000Z";

test("no change / one side changed", () => {
  assert.equal(d({}), "unchanged");
  assert.equal(d({ notionChanged: true }), "push-drime");
  assert.equal(d({ notionChanged: true, twoWay: false }), "push-drime");
  assert.equal(d({ drimeChanged: true }), "pull-notion");
  assert.equal(d({ drimeChanged: true, twoWay: false }), "drime-changed", "one-way never overwrites Notion and never ignores Drime edits");
});

test("both changed: every policy, both directions", () => {
  const both = { notionChanged: true, drimeChanged: true };
  const table: [ConflictPolicy, boolean, string, string?, string?][] = [
    ["skip", true, "conflict"],
    ["skip", false, "conflict"],
    ["notion-wins", true, "push-drime"],
    ["notion-wins", false, "push-drime"],
    ["drime-wins", true, "pull-notion"],
    ["drime-wins", false, "conflict"],             // cannot pull one-way -> never overwrite
    ["newest-wins", true, "push-drime", NEW, OLD],
    ["newest-wins", true, "pull-notion", OLD, NEW],
    ["newest-wins", false, "conflict", OLD, NEW],  // Drime newer but one-way
    ["newest-wins", false, "push-drime", NEW, OLD],
    ["newest-wins", true, "conflict", NEW, NEW],   // tie
    ["newest-wins", true, "conflict", undefined, NEW], // unknown time
  ];
  for (const [policy, twoWay, want, n, dr] of table) {
    assert.equal(d({ ...both, policy, twoWay, notionEditedAt: n, drimeEditedAt: dr }), want, `${policy} twoWay=${twoWay} n=${n} d=${dr}`);
  }
});

test("deletions: report by default, propagate only when asked, never over an edit", () => {
  assert.equal(d({ notionDeleted: true }), "deleted-notion");
  assert.equal(d({ notionDeleted: true, propagateDeletes: true }), "trash-drime");
  assert.equal(d({ notionDeleted: true, propagateDeletes: true, twoWay: false }), "trash-drime");
  assert.equal(d({ notionDeleted: true, propagateDeletes: true, drimeChanged: true }), "conflict");
  assert.equal(d({ notionDeleted: true, propagateDeletes: true, drimeChanged: true, policy: "notion-wins" }), "trash-drime");

  assert.equal(d({ drimeDeleted: true }), "deleted-drime");
  assert.equal(d({ drimeDeleted: true, propagateDeletes: true }), "archive-notion");
  assert.equal(d({ drimeDeleted: true, propagateDeletes: true, twoWay: false }), "deleted-drime", "one-way never archives Notion");
  assert.equal(d({ drimeDeleted: true, propagateDeletes: true, notionChanged: true }), "conflict");
  assert.equal(d({ drimeDeleted: true, propagateDeletes: true, notionChanged: true, policy: "drime-wins" }), "archive-notion");

  assert.equal(d({ notionDeleted: true, drimeDeleted: true }), "deleted-both");
});
