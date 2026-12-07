/**
 * Markdown (GFM + Obsidian) <-> IR.
 *
 * A small, careful, dependency-free parser and renderer covering what notes
 * actually use: ATX/setext headings, nested bullet / numbered / task lists,
 * block quotes, Obsidian callouts (`> [!tip]`), fenced + indented code,
 * GFM tables, images, links, autolinks, bold / italic / strike / inline code /
 * `<u>` underline / `==highlight==`, hr, `<details>` toggles, `$$` equations,
 * and Obsidian `[[wikilinks]]` / `![[embeds]]`.
 *
 * Conventions for references the caller resolves later (vault import):
 *   - `[[Target|alias]]`  -> inline href `wikilink:Target`
 *   - `![[file.png]]`     -> image block url `wikilink:file.png`
 *   - `![alt](rel/x.png)` -> image block url `rel/x.png` (as written)
 */
import type { IRBlock, IRInline } from "../ir.ts";
import { splitFrontMatter, type FrontMatter } from "./frontmatter.ts";

export const WIKILINK = "wikilink:";

// --- callouts -----------------------------------------------------------------

const CALLOUT_TYPE_EMOJI: Record<string, string> = {
  info: "ℹ️", tip: "💡", hint: "💡", important: "❗", warning: "⚠️", caution: "⚠️", attention: "⚠️",
  danger: "🚨", error: "❌", failure: "❌", fail: "❌", missing: "❌", bug: "🐛", success: "✅", check: "✅",
  done: "✅", question: "❓", help: "❓", faq: "❓", example: "📋", quote: "💬", cite: "💬",
  abstract: "📄", summary: "📄", tldr: "📄", todo: "☑️",
};
const EMOJI_CALLOUT_TYPE: Record<string, string> = {
  "ℹ": "info", "💡": "tip", "❗": "important", "⚠": "warning", "🚨": "danger", "❌": "failure",
  "🐛": "bug", "✅": "success", "❓": "question", "📋": "example", "💬": "quote", "📄": "abstract", "☑": "todo",
};
const stripVS = (s: string) => s.replace(/\uFE0F/g, "");

export function calloutTypeForEmoji(emoji?: string): { type: string; meta?: string } {
  if (!emoji) return { type: "note" };
  const t = EMOJI_CALLOUT_TYPE[stripVS(emoji)];
  return t ? { type: t } : { type: "note", meta: emoji };
}
export function emojiForCalloutType(type: string, meta?: string): string | undefined {
  if (meta && !/^[\w\s-]*$/.test(meta)) return meta.trim();
  return CALLOUT_TYPE_EMOJI[type.toLowerCase()];
}

// --- inline parsing -------------------------------------------------------------

type Style = Omit<IRInline, "text">;
export type InlineSeg = IRInline | { image: { url: string; alt: string } };

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const isWs = (c: string | undefined) => c === undefined || /\s/.test(c);
const isAlnum = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

export type InlineOptions = { softBreak?: "space" | "newline" };

class InlineParser {
  private s: string;
  private i = 0;
  private soft: "space" | "newline";
  constructor(s: string, opts: InlineOptions) { this.s = s; this.soft = opts.softBreak ?? "space"; }

  parse(): InlineSeg[] { return this.seq(null, {}).segs; }

  private runLen(ch: string, at: number): number { let n = 0; while (this.s[at + n] === ch) n++; return n; }

  /** Parse until `stop` closes (returns closed=true) or input ends. */
  private seq(stop: string | null, style: Style): { segs: InlineSeg[]; closed: boolean } {
    const out: InlineSeg[] = [];
    let buf = "";
    const flush = () => { if (buf) { out.push({ text: buf, ...style }); buf = ""; } };
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      const prev = this.i > 0 ? s[this.i - 1] : undefined;

      // closers for the current construct
      if (stop) {
        if ((stop === "*" || stop === "**") && c === "*") {
          const L = this.runLen("*", this.i);
          const canClose = !isWs(prev);
          const next = s[this.i + L];
          const canOpen = !isWs(next);
          if (stop === "**" && L >= 2 && canClose) { flush(); this.i += 2; return { segs: out, closed: true }; }
          if (stop === "*" && canClose && !(L === 2 && canOpen)) { flush(); this.i += 1; return { segs: out, closed: true }; }
        }
        if ((stop === "_" || stop === "__") && c === "_") {
          const L = this.runLen("_", this.i);
          const after = s[this.i + Math.min(L, stop.length)];
          if (L >= stop.length && !isWs(prev) && !isAlnum(after)) { flush(); this.i += stop.length; return { segs: out, closed: true }; }
        }
        if (stop === "~~" && s.startsWith("~~", this.i) && !isWs(prev)) { flush(); this.i += 2; return { segs: out, closed: true }; }
        if (stop === "==" && s.startsWith("==", this.i) && !isWs(prev)) { flush(); this.i += 2; return { segs: out, closed: true }; }
        if (stop.startsWith("</") && s.slice(this.i, this.i + stop.length).toLowerCase() === stop) {
          flush(); this.i += stop.length; return { segs: out, closed: true };
        }
      }

      // escapes
      if (c === "\\") {
        const n = s[this.i + 1];
        if (n === "\n") { buf += "\n"; this.i += 2; continue; }
        if (n !== undefined && PUNCT.test(n)) { buf += n; this.i += 2; continue; }
        buf += c; this.i++; continue;
      }
      // line breaks
      if (c === "\n") {
        const hard = /  +$/.test(buf);
        buf = buf.replace(/[ \t]+$/, "");
        buf += hard || this.soft === "newline" ? "\n" : " ";
        this.i++;
        while (s[this.i] === " " || s[this.i] === "\t") this.i++;
        continue;
      }
      // code spans
      if (c === "`") {
        const L = this.runLen("`", this.i);
        let j = this.i + L; let found = -1;
        while (j < s.length) {
          if (s[j] === "`") { const M = this.runLen("`", j); if (M === L) { found = j; break; } j += M; } else j++;
        }
        if (found >= 0) {
          let code = s.slice(this.i + L, found).replace(/\n/g, " ");
          if (code.length > 2 && code[0] === " " && code[code.length - 1] === " " && code.trim()) code = code.slice(1, -1);
          flush(); out.push({ text: code, ...style, code: true }); this.i = found + L; continue;
        }
        buf += "`".repeat(L); this.i += L; continue;
      }
      // obsidian comments %%...%%
      if (c === "%" && s.startsWith("%%", this.i)) {
        const end = s.indexOf("%%", this.i + 2);
        if (end >= 0) { this.i = end + 2; continue; }
      }
      // embeds / wikilinks
      if ((c === "!" && s.startsWith("![[", this.i)) || (c === "[" && s.startsWith("[[", this.i))) {
        const embed = c === "!";
        const start = this.i + (embed ? 3 : 2);
        const end = s.indexOf("]]", start);
        if (end > start && !s.slice(start, end).includes("\n")) {
          const inner = s.slice(start, end);
          const bar = inner.indexOf("|");
          const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
          const alias = bar >= 0 ? inner.slice(bar + 1).trim() : "";
          flush();
          if (embed && /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(target)) {
            out.push({ image: { url: WIKILINK + target, alt: /^\d+(x\d+)?$/.test(alias) ? "" : alias } });
          } else {
            const shown = alias || target.replace(/#\^?/, " > ").replace(/^ > /, "");
            out.push({ text: shown, ...style, href: WIKILINK + target });
          }
          this.i = end + 2; continue;
        }
      }
      // images / links
      if ((c === "!" && s[this.i + 1] === "[") || c === "[") {
        const img = c === "!";
        const lb = this.i + (img ? 1 : 0);
        const rb = this.matchBracket(lb);
        if (rb > 0 && s[rb + 1] === "(") {
          const dest = this.parseDest(rb + 1);
          if (dest) {
            const label = s.slice(lb + 1, rb);
            flush();
            if (img) out.push({ image: { url: dest.url, alt: label.replace(/\\([^\w\s])/g, "$1") } });
            else {
              const sub = new InlineParser(label, { softBreak: this.soft });
              const inner = sub.seq(null, { ...style }).segs;
              for (const seg of inner) {
                if ("image" in seg) out.push(seg);
                else out.push({ ...seg, href: dest.url });
              }
            }
            this.i = dest.end; continue;
          }
        }
        buf += c; this.i++; continue;
      }
      // autolinks <scheme:...>
      if (c === "<") {
        const m = /^<((?:https?|mailto|ftp):[^\s<>]+)>/i.exec(s.slice(this.i));
        if (m) { flush(); out.push({ text: m[1].replace(/^mailto:/i, ""), ...style, href: m[1] }); this.i += m[0].length; continue; }
        const tag = /^<(\/?)(u|ins|mark|s|del|strike|b|strong|i|em|code|kbd|br|sub|sup)\b[^>]*?(\/?)>/i.exec(s.slice(this.i));
        if (tag) {
          const name = tag[2].toLowerCase();
          if (name === "br") { buf += "\n"; this.i += tag[0].length; continue; }
          if (!tag[1] && !tag[3]) {
            const extra: Style =
              name === "u" || name === "ins" ? { underline: true } :
              name === "mark" ? { color: "yellow_background" } :
              name === "s" || name === "del" || name === "strike" ? { strikethrough: true } :
              name === "b" || name === "strong" ? { bold: true } :
              name === "i" || name === "em" ? { italic: true } :
              name === "code" || name === "kbd" ? { code: true } : {};
            const save = this.i;
            this.i += tag[0].length;
            flush();
            const r = this.seq(`</${name}>`, { ...style, ...extra });
            if (r.closed) { out.push(...r.segs); continue; }
            this.i = save; // unclosed: literal
          } else if (tag[1]) {
            // stray closing tag: drop it
            this.i += tag[0].length; continue;
          }
        }
        buf += c; this.i++; continue;
      }
      // bare URLs (GFM autolink extension)
      if ((c === "h" || c === "w") && (prev === undefined || /[\s(]/.test(prev))) {
        const m = /^(?:https?:\/\/|www\.)[^\s<]+/i.exec(s.slice(this.i));
        if (m) {
          let url = m[0];
          while (/[.,;:!?'"*_~]$/.test(url) || (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))) url = url.slice(0, -1);
          flush();
          out.push({ text: url, ...style, href: url.startsWith("www.") ? `https://${url}` : url });
          this.i += url.length; continue;
        }
      }
      // emphasis
      if (c === "*" || c === "_") {
        const L = this.runLen(c, this.i);
        const next = s[this.i + L];
        let canOpen = !isWs(next);
        if (c === "_") canOpen = canOpen && !isAlnum(prev);
        if (canOpen) {
          const take = L >= 2 ? 2 : 1;
          const delim = c.repeat(take);
          const save = this.i;
          this.i += take;
          const r = this.seq(delim, take === 2 ? { ...style, bold: true } : { ...style, italic: true });
          if (r.closed && r.segs.length) { flush(); out.push(...r.segs); continue; }
          this.i = save;
        }
        buf += c.repeat(L); this.i += L; continue;
      }
      if ((c === "~" || c === "=") && s[this.i + 1] === c && s[this.i + 2] !== c && !isWs(s[this.i + 2])) {
        const save = this.i;
        this.i += 2;
        const r = this.seq(c + c, c === "~" ? { ...style, strikethrough: true } : { ...style, color: "yellow_background" });
        if (r.closed && r.segs.length) { flush(); out.push(...r.segs); continue; }
        this.i = save; buf += c + c; this.i += 2; continue;
      }
      buf += c; this.i++;
    }
    flush();
    return { segs: out, closed: false };
  }

  private matchBracket(lb: number): number {
    let depth = 0;
    for (let j = lb; j < this.s.length; j++) {
      const ch = this.s[j];
      if (ch === "\\") { j++; continue; }
      if (ch === "`") { const L = this.runLen("`", j); const close = this.s.indexOf("`".repeat(L), j + L); if (close > 0) { j = close + L - 1; continue; } }
      if (ch === "[") depth++;
      else if (ch === "]") { depth--; if (depth === 0) return j; }
    }
    return -1;
  }

  private parseDest(lp: number): { url: string; end: number } | null {
    const s = this.s;
    let j = lp + 1;
    while (s[j] === " ") j++;
    let url = "";
    if (s[j] === "<") {
      const e = s.indexOf(">", j);
      if (e < 0) return null;
      url = s.slice(j + 1, e); j = e + 1;
    } else {
      let depth = 0; const st = j;
      while (j < s.length) {
        const ch = s[j];
        if (ch === "\\" && j + 1 < s.length) { j += 2; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") { if (depth === 0) break; depth--; }
        else if (/\s/.test(ch)) break;
        j++;
      }
      url = s.slice(st, j).replace(/\\([^\w\s])/g, "$1");
    }
    while (s[j] === " ") j++;
    if (s[j] === '"' || s[j] === "'") { const q = s[j]; const e = s.indexOf(q, j + 1); if (e < 0) return null; j = e + 1; while (s[j] === " ") j++; }
    if (s[j] !== ")") return null;
    return { url, end: j + 1 };
  }
}

function sameStyle(a: IRInline, b: IRInline): boolean {
  return !!a.bold === !!b.bold && !!a.italic === !!b.italic && !!a.underline === !!b.underline &&
    !!a.strikethrough === !!b.strikethrough && !!a.code === !!b.code && (a.color ?? "") === (b.color ?? "") && (a.href ?? "") === (b.href ?? "");
}

/** Merge adjacent same-style runs and drop empty ones. */
export function mergeRuns(runs: IRInline[]): IRInline[] {
  const out: IRInline[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = out[out.length - 1];
    if (last && sameStyle(last, r)) last.text += r.text;
    else {
      const c: IRInline = { text: r.text };
      for (const k of ["bold", "italic", "underline", "strikethrough", "code"] as const) if (r[k]) c[k] = true;
      if (r.color) c.color = r.color;
      if (r.href) c.href = r.href;
      out.push(c);
    }
  }
  return out;
}

export function parseInlineSegs(s: string, opts: InlineOptions = {}): InlineSeg[] {
  return new InlineParser(s, opts).parse();
}

/** Inline markdown -> IR runs (images inside are dropped to their alt text). */
export function parseInline(s: string, opts: InlineOptions = {}): IRInline[] {
  return mergeRuns(parseInlineSegs(s, opts).map((x) => ("image" in x ? { text: x.image.alt } : x)));
}

// --- block parsing ----------------------------------------------------------------

export type MarkdownParseOptions = InlineOptions;

const expandTabs = (l: string) => l.replace(/^[ \t]+/, (ws) => ws.replace(/\t/g, "    "));
const indentOf = (l: string) => /^ */.exec(l)![0].length;
const isBlank = (l: string | undefined) => l === undefined || l.trim() === "";

const RE_FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const RE_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_LIST = /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const RE_QUOTE = /^ {0,3}> ?/;
const RE_TABLE_DELIM = /^ {0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const RE_DETAILS = /^ {0,3}<details\b[^>]*>/i;
const RE_MATH = /^ {0,3}\$\$/;

function startsBlock(line: string, next?: string): boolean {
  return RE_FENCE.test(line) || RE_HEADING.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) ||
    RE_DETAILS.test(line) || RE_MATH.test(line) || /^ {0,3}<!--/.test(line) ||
    (RE_LIST.test(line) && !!RE_LIST.exec(line)![4]?.trim()) ||
    (line.includes("|") && next !== undefined && RE_TABLE_DELIM.test(next) && next.includes("-"));
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = ""; let inCode = 0;
  for (let k = 0; k < t.length; k++) {
    const ch = t[k];
    if (ch === "\\" && t[k + 1] === "|") { cur += "|"; k++; continue; }
    if (ch === "`") inCode ^= 1;
    if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

export function parseMarkdownBlocks(input: string, opts: MarkdownParseOptions = {}): IRBlock[] {
  const lines = input.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  return parseLines(lines, opts);
}

function paragraphBlocks(text: string, opts: MarkdownParseOptions): IRBlock[] {
  const segs = parseInlineSegs(text, opts);
  const out: IRBlock[] = [];
  let runs: IRInline[] = [];
  const flush = () => {
    const m = mergeRuns(runs);
    // trim the paragraph edges
    if (m.length) { m[0].text = m[0].text.replace(/^\s+/, ""); m[m.length - 1].text = m[m.length - 1].text.replace(/\s+$/, ""); }
    const kept = m.filter((r) => r.text);
    if (kept.length) out.push({ type: "paragraph", text: kept });
    runs = [];
  };
  for (const seg of segs) {
    if ("image" in seg) { flush(); out.push({ type: "image", url: seg.image.url, ...(seg.image.alt ? { caption: seg.image.alt } : {}) }); }
    else runs.push(seg);
  }
  flush();
  return out;
}

function firstAsText(blocks: IRBlock[]): { text: IRInline[]; rest: IRBlock[] } {
  if (blocks[0]?.type === "paragraph") return { text: blocks[0].text ?? [], rest: blocks.slice(1) };
  return { text: [], rest: blocks };
}

function parseLines(lines: string[], opts: MarkdownParseOptions): IRBlock[] {
  const blocks: IRBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    // fenced code
    let m = RE_FENCE.exec(line);
    if (m) {
      const ind = m[1].length; const fence = m[2]; const lang = m[3] || "text";
      const buf: string[] = []; i++;
      while (i < lines.length) {
        const cl = lines[i];
        const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(cl);
        if (close) { i++; break; }
        buf.push(cl.slice(Math.min(ind, indentOf(cl))));
        i++;
      }
      blocks.push({ type: "code", language: lang, text: [{ text: buf.join("\n") }] });
      continue;
    }
    // indented code (not inside a paragraph: paragraphs consume their own lines)
    if (indentOf(line) >= 4) {
      const buf: string[] = [];
      while (i < lines.length && (indentOf(lines[i]) >= 4 || (isBlank(lines[i]) && i + 1 < lines.length && indentOf(lines[i + 1]) >= 4))) {
        buf.push(lines[i].slice(4)); i++;
      }
      blocks.push({ type: "code", language: "text", text: [{ text: buf.join("\n").replace(/\n+$/, "") }] });
      continue;
    }
    // $$ math
    if (RE_MATH.test(line)) {
      const rest = line.trim().slice(2);
      if (rest.trim().endsWith("$$") && rest.trim().length > 2) { blocks.push({ type: "equation", latex: rest.trim().slice(0, -2).trim() }); i++; continue; }
      const buf: string[] = rest.trim() ? [rest.trim()] : []; i++;
      while (i < lines.length) {
        const t = lines[i].trim();
        if (t.endsWith("$$")) { if (t.length > 2) buf.push(t.slice(0, -2)); i++; break; }
        buf.push(lines[i]); i++;
      }
      blocks.push({ type: "equation", latex: buf.join("\n").trim() });
      continue;
    }
    // html comment
    if (/^ {0,3}<!--/.test(line)) {
      while (i < lines.length && !lines[i].includes("-->")) i++;
      i++; continue;
    }
    // heading
    m = RE_HEADING.exec(line);
    if (m) {
      blocks.push({ type: "heading", level: Math.min(m[1].length, 3), text: parseInline((m[2] ?? "").trim(), opts) });
      i++; continue;
    }
    // hr
    if (RE_HR.test(line)) { blocks.push({ type: "divider" }); i++; continue; }
    // details -> toggle
    if (RE_DETAILS.test(line)) {
      const buf: string[] = []; let depth = 0;
      while (i < lines.length) {
        const l = lines[i];
        depth += (l.match(/<details\b/gi)?.length ?? 0) - (l.match(/<\/details>/gi)?.length ?? 0);
        buf.push(l); i++;
        if (depth <= 0) break;
      }
      let inner = buf.join("\n").replace(/^\s*<details\b[^>]*>/i, "").replace(/<\/details>\s*$/i, "");
      let summary = "";
      const sm = /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
      if (sm) { summary = sm[1].trim(); inner = inner.slice(sm[0].length); }
      const children = parseLines(inner.split("\n"), opts);
      blocks.push({ type: "toggle", text: parseInline(summary, opts), ...(children.length ? { children } : {}) });
      continue;
    }
    // block quote / callout
    if (RE_QUOTE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) { buf.push(lines[i].replace(RE_QUOTE, "")); i++; }
      const cm = /^\[!([\w-]+)(?:\|([^\]]*))?\]([+-]?)[ \t]*(.*)$/.exec(buf[0] ?? "");
      if (cm) {
        const emoji = emojiForCalloutType(cm[1], cm[2]);
        const body = parseLines(buf.slice(1), opts);
        let text: IRInline[]; let children: IRBlock[];
        if (cm[4].trim()) { text = parseInline(cm[4].trim(), opts); children = body; }
        else { const f = firstAsText(body); text = f.text; children = f.rest; }
        blocks.push({ type: "callout", text, ...(emoji ? { emoji } : {}), ...(children.length ? { children } : {}) });
        continue;
      }
      const inner = parseLines(buf, opts);
      const f = firstAsText(inner);
      blocks.push({ type: "quote", text: f.text, ...(f.rest.length ? { children: f.rest } : {}) });
      continue;
    }
    // table
    if (line.includes("|") && i + 1 < lines.length && RE_TABLE_DELIM.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const rows: IRInline[][][] = [splitRow(line).map((c) => parseInline(c, opts))];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) { rows.push(splitRow(lines[i]).map((c) => parseInline(c, opts))); i++; }
      const width = rows[0].length;
      for (const r of rows) { while (r.length < width) r.push([]); r.length = width; }
      blocks.push({ type: "table", tableRows: rows });
      continue;
    }
    // list item
    m = RE_LIST.exec(line);
    if (m && (m[4]?.trim() || isBlank(lines[i + 1]) === false)) {
      const markerIndent = m[1].length;
      const marker = m[2];
      const gap = m[3] ?? " ";
      const contentIndent = markerIndent + marker.length + (gap.length > 4 ? 1 : Math.max(gap.length, 1));
      const childIndent = Math.min(contentIndent, markerIndent + 2);
      const item: string[] = [m[4] ?? ""];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (isBlank(l)) {
          let k = i; while (k < lines.length && isBlank(lines[k])) k++;
          if (k < lines.length && indentOf(lines[k]) >= childIndent) { for (; i < k; i++) item.push(""); continue; }
          break;
        }
        if (indentOf(l) >= childIndent) { item.push(l.slice(childIndent)); i++; continue; }
        // lazy paragraph continuation
        if (!isBlank(item[item.length - 1]) && !startsBlock(l, lines[i + 1]) && item.length === 1) { item.push(l.trim()); i++; continue; }
        break;
      }
      let first = item[0];
      let type: IRBlock["type"] = /^\d/.test(marker) ? "numbered_list_item" : "bulleted_list_item";
      let checked: boolean | undefined;
      const tm = /^\[([ xX])\](?:[ \t]+(.*)|$)/.exec(first);
      if (tm && type === "bulleted_list_item") { type = "to_do"; checked = tm[1] !== " "; first = tm[2] ?? ""; item[0] = first; }
      const inner = parseLines(item, opts);
      // a first line that is itself a block (e.g. "- # heading") keeps it as a child
      let text: IRInline[] = []; let children = inner;
      if (inner[0]?.type === "paragraph" && !startsBlock(item[0])) { text = inner[0].text ?? []; children = inner.slice(1); }
      blocks.push({ type, ...(type === "to_do" ? { checked } : {}), text, ...(children.length ? { children } : {}) });
      continue;
    }
    // paragraph (+ setext heading)
    const buf: string[] = [line.replace(/^\s+/, "")];
    i++;
    let setext = 0;
    while (i < lines.length && !isBlank(lines[i])) {
      const l = lines[i];
      if (/^ {0,3}=+\s*$/.test(l)) { setext = 1; i++; break; }
      if (/^ {0,3}-+\s*$/.test(l)) { setext = 2; i++; break; }
      if (startsBlock(l, lines[i + 1])) break;
      buf.push(l.replace(/^\s+/, "")); i++;
    }
    if (setext) { blocks.push({ type: "heading", level: setext, text: parseInline(buf.join("\n"), opts) }); continue; }
    blocks.push(...paragraphBlocks(buf.join("\n"), opts));
  }
  return blocks;
}

/** Parse a whole note: front-matter (if any) + blocks. */
export function parseMarkdown(md: string, opts: MarkdownParseOptions = {}): { frontMatter: FrontMatter | null; blocks: IRBlock[] } {
  const { data, body } = splitFrontMatter(md);
  return { frontMatter: data, blocks: parseMarkdownBlocks(body, opts) };
}

/** Markdown -> IR blocks (front-matter is skipped). */
export function markdownToIR(md: string, opts: MarkdownParseOptions = {}): IRBlock[] {
  return parseMarkdown(md, opts).blocks;
}

// --- rendering ------------------------------------------------------------------

export type MarkdownRenderOptions = {
  flavor?: "gfm" | "obsidian";
  /** Rewrite a link href. Return `wikilink:Target` to emit `[[Target|text]]`. */
  mapLink?: (href: string, text: string) => string | undefined;
  /** Rewrite an image url. Return `wikilink:file.png` to emit `![[file.png]]`. */
  mapImage?: (url: string) => string | undefined;
  /** Render a child_page block; return null to omit it. Default: a link/text line. */
  childPage?: (b: IRBlock) => string | null;
  /** Render a child_database block; return null to omit it. */
  childDatabase?: (b: IRBlock) => string | null;
};

type Mark = "bold" | "italic" | "strikethrough" | "underline" | "highlight";
const MARK_ORDER: Mark[] = ["bold", "italic", "strikethrough", "underline", "highlight"];
const OPEN: Record<Mark, string> = { bold: "**", italic: "*", strikethrough: "~~", underline: "<u>", highlight: "==" };
const CLOSE: Record<Mark, string> = { bold: "**", italic: "*", strikethrough: "~~", underline: "</u>", highlight: "==" };

function escapeText(t: string, inTable: boolean): string {
  let s = t.replace(/([\\`*[\]~])/g, "\\$1").replace(/<(?=[A-Za-z/!])/g, "\\<").replace(/==/g, "=\\=").replace(/\$\$/g, "\\$\\$");
  // "_" only matters at a word boundary (intraword underscores never emphasize)
  s = s.replace(/_/g, (_m, at: number, all: string) => (isAlnum(all[at - 1]) && isAlnum(all[at + 1]) ? "_" : "\\_"));
  // plain-text urls must not become autolinks on re-import
  s = s.replace(/\b(https?):\/\//gi, "$1\\://").replace(/\bwww\./gi, "www\\.");
  s = s.replace(/%%/g, "%\\%");
  if (inTable) s = s.replace(/\|/g, "\\|");
  return s;
}

function codeSpan(t: string): string {
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((x) => x.length));
  const fence = "`".repeat(longest + 1);
  const pad = t.startsWith("`") || t.endsWith("`") || (t.startsWith(" ") && t.endsWith(" ") && t.trim()) ? " " : "";
  return fence + pad + t + pad + fence;
}

function marksOf(r: IRInline, flavor: string): Set<Mark> {
  const m = new Set<Mark>();
  if (r.bold) m.add("bold");
  if (r.italic) m.add("italic");
  if (r.strikethrough) m.add("strikethrough");
  if (r.underline) m.add("underline");
  if (r.color === "yellow_background" && flavor === "obsidian") m.add("highlight");
  return m;
}

/** Render a sequence of runs (no links) with properly nested markers. */
function renderMarked(runs: IRInline[], flavor: string, inTable: boolean, nl: string): string {
  let out = "";
  const stack: Mark[] = [];
  const closeTo = (keep: Set<Mark>) => {
    // close from the top until every open mark is wanted (stack order)
    let cut = stack.findIndex((mk) => !keep.has(mk));
    if (cut < 0) return;
    while (stack.length > cut) out += CLOSE[stack.pop()!];
  };
  for (const r of runs) {
    if (!r.text) continue;
    let text = r.text;
    // whitespace cannot hug a delimiter: move edges outside
    const lead = /^\s*/.exec(text)![0];
    const trail = text.length > lead.length ? /\s*$/.exec(text)![0] : "";
    const core = text.slice(lead.length, text.length - trail.length);
    const want = core ? marksOf(r, flavor) : new Set<Mark>();
    if (lead) { closeTo(new Set()); out += escapeWs(lead, inTable, nl); }
    closeTo(want);
    for (const mk of MARK_ORDER) if (want.has(mk) && !stack.includes(mk)) { stack.push(mk); out += OPEN[mk]; }
    if (core) out += r.code ? codeSpan(core.replace(/\n/g, " ")) : escapeWs(escapeText(core, inTable), inTable, nl);
    if (trail) { closeTo(new Set()); out += escapeWs(trail, inTable, nl); }
  }
  closeTo(new Set());
  return out;
}

function escapeWs(s: string, inTable: boolean, nl: string): string {
  return s.replace(/\n/g, inTable ? "<br>" : nl);
}

export function renderInline(runs: IRInline[] | undefined, opts: MarkdownRenderOptions = {}, inTable = false): string {
  const flavor = opts.flavor ?? "gfm";
  const nl = flavor === "obsidian" ? "\n" : "\\\n";
  const merged = mergeRuns(runs ?? []);
  let out = "";
  let k = 0;
  while (k < merged.length) {
    const href = merged[k].href;
    let j = k;
    while (j < merged.length && merged[j].href === href) j++;
    const group = merged.slice(k, j);
    if (!href) out += renderMarked(group, flavor, inTable, nl);
    else {
      const text = group.map((g) => g.text).join("");
      const mapped = opts.mapLink ? opts.mapLink(href, text) ?? href : href;
      if (mapped.startsWith(WIKILINK)) {
        const target = mapped.slice(WIKILINK.length);
        out += text && text !== target ? `[[${target}|${text.replace(/[\]|]/g, " ")}]]` : `[[${target}]]`;
      } else {
        const inner = renderMarked(group, flavor, inTable, nl) || escapeText(mapped, inTable);
        const isAuto = text === mapped && /^https?:\/\/\S+$/.test(mapped) && group.every((g) => !marksOf(g, flavor).size && !g.code);
        out += isAuto ? `<${mapped}>` : `[${inner}](${destOut(mapped)})`;
      }
    }
    k = j;
  }
  return out;
}

function destOut(u: string): string {
  if (/[\s<>()]/.test(u)) return `<${u.replace(/>/g, "%3E")}>`;
  return u;
}

/** Escape characters that would turn a paragraph line into another block. */
function escapeLineStart(line: string): string {
  if (/^(#{1,6})(\s|$)/.test(line) || /^>/.test(line) || /^[-+*][ \t]/.test(line) || /^(```|~~~)/.test(line) ||
      /^<details/i.test(line) || /^(-{3,}|_{3,}|\*{3,})\s*$/.test(line) || /^[-=]+\s*$/.test(line) || /^\|/.test(line)) return "\\" + line;
  const num = /^(\d{1,9})([.)])(\s.*|$)/.exec(line);
  if (num) return `${num[1]}\\${num[2]}${num[3]}`;
  return line;
}

function inlineBlockText(runs: IRInline[] | undefined, opts: MarkdownRenderOptions): string {
  return renderInline(runs, opts).split("\n").map((l) => escapeLineStart(l.replace(/^[ \t]+/, ""))).join("\n");
}

const indentLines = (s: string, pad: string) => s.split("\n").map((l) => (l ? pad + l : l)).join("\n");
const prefixLines = (s: string, pre: string) => s.split("\n").map((l) => (l ? pre + l : pre.trimEnd())).join("\n");

function renderImage(b: IRBlock, opts: MarkdownRenderOptions): string {
  const url = b.url ?? "";
  const mapped = opts.mapImage ? opts.mapImage(url) ?? url : url;
  const cap = (b.caption ?? "").replace(/\n/g, " ");
  if (mapped.startsWith(WIKILINK)) return `![[${mapped.slice(WIKILINK.length)}${cap ? "|" + cap.replace(/[\]|]/g, " ") : ""}]]`;
  return `![${cap.replace(/([\\[\]])/g, "\\$1")}](${destOut(mapped)})`;
}

function renderTable(rows: IRInline[][][], opts: MarkdownRenderOptions): string {
  if (!rows.length) return "";
  const width = Math.max(1, ...rows.map((r) => r.length));
  const line = (r: IRInline[][]) => `| ${Array.from({ length: width }, (_, k) => renderInline(r[k], opts, true) || " ").join(" | ")} |`;
  return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

const isListType = (t: string) => t === "bulleted_list_item" || t === "numbered_list_item" || t === "to_do";

function renderBlock(b: IRBlock, opts: MarkdownRenderOptions, ordinal: number): string | null {
  const kids = (bs: IRBlock[] | undefined) => renderBlocks(bs ?? [], opts);
  switch (b.type) {
    case "heading": return `${"#".repeat(Math.min(Math.max(b.level ?? 1, 1), 6))} ${renderInline(b.text, opts).replace(/\n/g, " ")}`;
    case "paragraph": {
      const t = inlineBlockText(b.text, opts);
      const body = b.children?.length ? kids(b.children) : "";
      return [t, body].filter(Boolean).join("\n\n");
    }
    case "bulleted_list_item":
    case "numbered_list_item":
    case "to_do": {
      const marker = b.type === "numbered_list_item" ? `${ordinal}.` : "-";
      const task = b.type === "to_do" ? (b.checked ? "[x] " : "[ ] ") : "";
      const pad = " ".repeat(marker.length + 1);
      const first = inlineBlockText(b.text, opts).split("\n").map((l, n) => (n ? pad + l : l)).join("\n");
      let out = `${marker} ${task}${first}`.trimEnd();
      if (b.children?.length) {
        const sep = isListType(b.children[0].type) ? "\n" : "\n\n";
        out += sep + indentLines(kids(b.children), pad);
      }
      return out;
    }
    case "quote": {
      const parts = [inlineBlockText(b.text, opts), b.children?.length ? kids(b.children) : ""].filter(Boolean);
      return prefixLines(parts.join("\n\n") || "", "> ");
    }
    case "callout": {
      const { type, meta } = calloutTypeForEmoji(b.emoji);
      const head = `[!${type}${meta ? "|" + meta : ""}]`;
      const parts = [inlineBlockText(b.text, opts), b.children?.length ? kids(b.children) : ""].filter(Boolean);
      return prefixLines(head + (parts.length ? "\n" + parts.join("\n\n") : ""), "> ");
    }
    case "toggle": {
      const summary = renderInline(b.text, opts).replace(/\n/g, " ");
      const body = b.children?.length ? kids(b.children) : "";
      return `<details>\n<summary>${summary}</summary>\n\n${body ? body + "\n\n" : ""}</details>`;
    }
    case "code": {
      const t = (b.text ?? []).map((x) => x.text).join("");
      const longest = Math.max(2, ...(t.match(/^ {0,3}`{3,}/gm) ?? []).map((x) => x.trim().length));
      const fence = "`".repeat(longest + 1);
      const lang = !b.language || /^(plain ?text|text)$/i.test(b.language) ? "" : b.language.replace(/\s+/g, "-");
      return `${fence}${lang}\n${t}\n${fence}`;
    }
    case "divider": return "---";
    case "image": return renderImage(b, opts);
    case "equation": return `$$\n${b.latex ?? ""}\n$$`;
    case "table": return renderTable(b.tableRows ?? [], opts);
    case "bookmark": {
      const text = (b.text ?? []).map((x) => x.text).join("") || b.url || "";
      return renderInline([{ text, href: b.url }], opts);
    }
    case "column_list":
    case "column": return kids(b.children);
    case "child_page": {
      if (opts.childPage) return opts.childPage(b);
      const t = (b.text ?? []).map((x) => x.text).join("") || "Untitled page";
      return inlineBlockText([{ text: t }], opts);
    }
    case "child_database": {
      if (opts.childDatabase) return opts.childDatabase(b);
      const db = b.database;
      if (!db) return inlineBlockText([{ text: (b.text ?? []).map((x) => x.text).join("") || "Database", italic: true }], opts);
      const props = db.properties.filter((p) => !p.isTitle);
      const head: IRInline[][] = [[{ text: db.properties.find((p) => p.isTitle)?.name ?? "Name" }], ...props.map((p) => [{ text: p.name }])];
      const rows = db.rows.map((r) => [[{ text: r.title }], ...props.map((p) => {
        const v = r.cells[p.name];
        return [{ text: v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v) }];
      })]);
      return `**${db.title}**\n\n${renderTable([head, ...rows], opts)}`;
    }
    default: return inlineBlockText(b.text, opts);
  }
}

export function renderBlocks(blocks: IRBlock[], opts: MarkdownRenderOptions = {}): string {
  const parts: string[] = [];
  let prevType = "";
  let ordinal = 0;
  for (const b of blocks) {
    ordinal = b.type === "numbered_list_item" ? (prevType === "numbered_list_item" ? ordinal + 1 : 1) : 0;
    const r = renderBlock(b, opts, ordinal);
    if (r === null || r === "") { continue; }
    const tight = isListType(b.type) && isListType(prevType);
    if (parts.length) parts.push(tight ? "\n" : "\n\n");
    parts.push(r);
    prevType = b.type;
  }
  return parts.join("");
}

/** IR blocks -> Markdown text. */
export function irToMarkdown(blocks: IRBlock[], opts: MarkdownRenderOptions = {}): string {
  const s = renderBlocks(blocks, opts);
  return s ? s + "\n" : "";
}
