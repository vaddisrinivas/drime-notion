import { test } from "node:test";
import assert from "node:assert/strict";
import { fidelityReport, formatFidelity } from "../../packages/core/src/index.ts";

const para = (t = "x") => ({ type: "paragraph", content: [{ type: "text", text: t, styles: {} }], children: [] });

test("empty content: zero blocks, no degradations", () => {
  const f = fidelityReport([], "drime");
  assert.deepEqual(f, { blocks: 0, histogram: {}, warnings: [] });
  assert.equal(formatFidelity(f, "drime"), "fidelity → drime: 0 block(s) []\n  • no degradations — full-fidelity transfer");
  assert.equal(fidelityReport(undefined as any, "notion").blocks, 0);
});

test("histogram counts nested blocks", () => {
  const f = fidelityReport([para(), { type: "toggleListItem", children: [para(), para()] }, { type: "heading" }], "drime");
  assert.equal(f.blocks, 5);
  assert.deepEqual(f.histogram, { paragraph: 3, toggleListItem: 1, heading: 1 });
  assert.deepEqual(f.warnings, []);
});

test("notion target: sub-pages, inline databases, images", () => {
  const f = fidelityReport([{ type: "subPage" }, { type: "subPage" }, { type: "inlineDatabase" }, { type: "image" }], "notion");
  assert.equal(f.warnings.length, 3);
  assert.match(f.warnings[0], /^2 sub-page link\(s\): become placeholder/);
  assert.match(f.warnings[1], /^1 inline database\(s\)/);
  assert.match(f.warnings[2], /1 image\(s\): re-hosted to permanent external urls/);
});

test("drime target: sub-pages kept as links; images re-hosted to Drime", () => {
  const f = fidelityReport([{ type: "subPage" }, { type: "inlineDatabase" }, { type: "image" }], "drime");
  assert.equal(f.warnings.length, 2);
  assert.match(f.warnings[0], /kept as links/);
  assert.match(f.warnings[1], /permanent Drime urls/);
});

test("notion target warns when a column layout has <2 populated columns", () => {
  const one = [{ type: "columnList", children: [{ type: "column", children: [para()] }, { type: "column", children: [] }] }];
  assert.ok(fidelityReport(one, "notion").warnings.some((w) => /1 populated column\(s\) will be flattened/.test(w)));
  assert.equal(fidelityReport(one, "drime").warnings.length, 0);
  const two = [{ type: "columnList", children: [{ type: "column", children: [para()] }, { type: "column", children: [para()] }] }];
  assert.deepEqual(fidelityReport(two, "notion").warnings, []);
});

test("formatFidelity sorts types by count and bullets warnings", () => {
  const f = fidelityReport([{ type: "image" }, para(), para()], "notion");
  const out = formatFidelity(f, "notion");
  const lines = out.split("\n");
  assert.equal(lines[0], "fidelity → notion: 3 block(s) [paragraph×2, image×1]");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith("  • 1 image(s)"));
});
