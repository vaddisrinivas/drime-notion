/**
 * Stable content hashing of IR pages, used by sync to tell a real content
 * change from a timestamp-only change (a Drime editor re-save, a Notion
 * "touch", a re-signed S3 image URL). Pure JS, no node:* — runs anywhere.
 *
 * Normalization drops everything that is not content: source/target ids,
 * edit times, false/empty style flags, empty text runs, adjacent runs with
 * identical styling (merged), "default" colors, and the volatile query string
 * of signed file URLs. Sub-page / inline-database blocks hash by kind + id
 * only (titles differ by system; their content is hashed on its own page).
 */
import type { IRBlock, IRInline, IRPage } from "../ir.ts";

const STYLE_KEYS = ["bold", "italic", "underline", "strikethrough", "code"] as const;

/** Signed / proxied file URLs carry an expiring query string; drop it. */
export function stableUrl(u: string | undefined): string | undefined {
  if (!u) return undefined;
  if (/amazonaws\.com|X-Amz-|notion-static\.com|notion\.(so|site)\/image\//i.test(u)) return u.split("?")[0];
  return u;
}

function normRuns(runs: IRInline[] | undefined): any[] | undefined {
  if (!runs?.length) return undefined;
  const out: any[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const n: any = { t: r.text };
    for (const k of STYLE_KEYS) if (r[k]) n[k] = true;
    if (r.color && r.color !== "default") n.color = r.color;
    if (r.href) n.href = r.href;
    const prev = out[out.length - 1];
    const sameStyle = prev && JSON.stringify({ ...prev, t: "" }) === JSON.stringify({ ...n, t: "" });
    if (sameStyle) prev.t += n.t; else out.push(n);
  }
  return out.length ? out : undefined;
}

export function normalizeBlock(b: IRBlock): any {
  if (b.type === "child_page" || b.type === "child_database") return { type: b.type, ...(b.sourceId ? { ref: b.sourceId.replace(/-/g, "") } : {}) };
  const n: any = { type: b.type };
  const text = normRuns(b.text);
  if (text) n.text = text;
  if (b.type === "heading") n.level = b.level ?? 1;
  if (b.type === "to_do") n.checked = !!b.checked;
  if (b.language && b.language !== "plain text") n.language = b.language;
  const url = stableUrl(b.url);
  if (url) n.url = url;
  if (b.caption) n.caption = b.caption;
  if (b.emoji) n.emoji = b.emoji;
  if (b.latex) n.latex = b.latex;
  if (b.tableRows?.length) n.rows = b.tableRows.map((r) => r.map((c) => normRuns(c) ?? []));
  if (b.children?.length) n.children = b.children.map(normalizeBlock);
  return n;
}

export function normalizePage(p: IRPage): any {
  const n: any = { title: (p.title ?? "").trim(), blocks: (p.blocks ?? []).map(normalizeBlock) };
  const icon = stableUrl(p.icon);
  if (icon) n.icon = icon;
  return n;
}

/** JSON with sorted keys (deterministic). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

/** cyrb53 (53-bit) with a seed — fast, well-distributed, dependency-free. */
function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function hashString(s: string): string {
  return cyrb53(s, 0).toString(16).padStart(14, "0") + cyrb53(s, 0x9e3779b9).toString(16).padStart(14, "0");
}

/** Content hash of a page (title + icon + normalized block tree). */
export function hashPage(p: IRPage): string {
  return hashString(stableStringify(normalizePage(p)));
}

/** Block count incl. nested children. */
export function countIRBlocks(blocks: IRBlock[] | undefined): number {
  let n = 0;
  for (const b of blocks ?? []) n += 1 + countIRBlocks(b.children);
  return n;
}
