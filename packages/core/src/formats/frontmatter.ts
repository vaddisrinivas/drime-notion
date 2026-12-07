/**
 * YAML front-matter (the subset Obsidian / static-site notes actually use):
 * `key: scalar`, `key: [a, b]`, block lists (`key:` then `- a` lines), quoted
 * strings, numbers, booleans, null. Nested maps are kept as their raw text.
 * Pure string <-> object; no dependencies.
 */

export type FrontValue = string | number | boolean | null | FrontValue[];
export type FrontMatter = Record<string, FrontValue>;

const FM_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** Split a note into its front-matter (null when absent) and body. */
export function splitFrontMatter(md: string): { data: FrontMatter | null; body: string } {
  const m = FM_RE.exec(md);
  if (!m) return { data: null, body: md.replace(/^﻿/, "") };
  return { data: parseYamlSubset(m[1]), body: md.slice(m[0].length) };
}

function unquote(s: string): string {
  if (s.length >= 2 && s[0] === '"' && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s[0] === "'" && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function splitFlow(s: string): string[] {
  // split "a, 'b, c', d" on top-level commas
  const out: string[] = [];
  let cur = ""; let q: string | null = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ",") { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseScalar(raw: string): FrontValue {
  const s = raw.trim().replace(/\s+#.*$/, "");
  if (s === "" || s === "~" || s === "null") return null;
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map(parseScalar);
  if (s[0] === '"' || s[0] === "'") return unquote(s);
  if (s === "true" || s === "false") return s === "true";
  if (/^-?\d+(\.\d+)?$/.test(s) && !/^0\d/.test(s)) return Number(s);
  return s;
}

export function parseYamlSubset(text: string): FrontMatter {
  const out: FrontMatter = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^([^\s:#][^:]*?)\s*:(?:\s+(.*)|\s*)$/.exec(line);
    if (!m) continue;
    const key = unquote(m[1].trim());
    const rest = (m[2] ?? "").trim();
    if (rest === "" || rest === "|" || rest === ">") {
      // block list or nested map / block scalar
      const items: FrontValue[] = [];
      const raw: string[] = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+\S/.test(lines[j]) || /^-\s/.test(lines[j]) || !lines[j].trim())) {
        if (!lines[j].trim()) { raw.push(""); j++; continue; }
        const li = /^\s*-\s+(.*)$/.exec(lines[j]);
        if (li && rest === "") items.push(parseScalar(li[1]));
        raw.push(lines[j].trim());
        j++;
      }
      while (raw.length && raw[raw.length - 1] === "") raw.pop();
      if (rest === "|" ) out[key] = raw.join("\n");
      else if (rest === ">") out[key] = raw.join(" ").trim();
      else if (items.length && items.length === raw.filter(Boolean).length) out[key] = items;
      else out[key] = raw.length ? raw.join("\n") : null;
      i = j - 1;
      continue;
    }
    out[key] = parseScalar(rest);
  }
  return out;
}

function quoteIfNeeded(s: string): string {
  if (s === "" || /^[\s]|[\s]$/.test(s) || /: |:$| #|\n/.test(s) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) ||
      /^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(s)) return JSON.stringify(s);
  return s;
}

function scalarOut(v: FrontValue): string {
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(scalarOut).join(", ")}]`;
  return quoteIfNeeded(v);
}

/** Serialize to a `---` fenced block (empty string when there is nothing). */
export function stringifyFrontMatter(data: FrontMatter | null | undefined): string {
  if (!data) return "";
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  if (!keys.length) return "";
  const lines = keys.map((k) => {
    const v = data[k];
    const key = /^[A-Za-z0-9_][\w -]*$/.test(k) ? k : JSON.stringify(k);
    if (Array.isArray(v)) return v.length ? `${key}:\n${v.map((x) => `  - ${scalarOut(x)}`).join("\n")}` : `${key}: []`;
    return `${key}: ${scalarOut(v)}`;
  });
  return `---\n${lines.join("\n")}\n---\n`;
}
