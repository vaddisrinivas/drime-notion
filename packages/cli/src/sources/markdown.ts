import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { IRBlock, IRInline, IRPage, SourceAdapter } from "../../../core/src/index.ts";

/** Minimal Markdown -> IR source (handy for testing the pipeline with no creds). */

function parseInline(s: string): IRInline[] {
  const out: IRInline[] = [];
  // order matters: links, code, bold, italic
  const re = /(\[([^\]]+)\]\(([^)]+)\))|(`([^`]+)`)|(\*\*([^*]+)\*\*)|(\*([^*]+)\*)|(_([^_]+)_)/g;
  let last = 0; let m: RegExpExecArray | null;
  const push = (text: string, extra: Partial<IRInline> = {}) => { if (text) out.push({ text, ...extra }); };
  while ((m = re.exec(s))) {
    push(s.slice(last, m.index));
    if (m[1]) push(m[2], { href: m[3] });
    else if (m[4]) push(m[5], { code: true });
    else if (m[6]) push(m[7], { bold: true });
    else if (m[8]) push(m[9], { italic: true });
    else if (m[10]) push(m[11], { italic: true });
    last = re.lastIndex;
  }
  push(s.slice(last));
  return out.length ? out : [{ text: s }];
}

export function markdownToIR(md: string): IRBlock[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: IRBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const lang = line.slice(3).trim() || "text";
      const buf: string[] = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++; // closing fence
      blocks.push({ type: "code", language: lang, text: [{ text: buf.join("\n") }] });
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) { blocks.push({ type: "heading", level: h[1].length, text: parseInline(h[2]) }); i++; continue; }
    const todo = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (todo) { blocks.push({ type: "to_do", checked: todo[1].toLowerCase() === "x", text: parseInline(todo[2]) }); i++; continue; }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) { blocks.push({ type: "bulleted_list_item", text: parseInline(bullet[1]) }); i++; continue; }
    const num = /^\d+\.\s+(.*)$/.exec(line);
    if (num) { blocks.push({ type: "numbered_list_item", text: parseInline(num[1]) }); i++; continue; }
    const quote = /^>\s+(.*)$/.exec(line);
    if (quote) { blocks.push({ type: "quote", text: parseInline(quote[1]) }); i++; continue; }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) { blocks.push({ type: "divider" }); i++; continue; }
    if (line.trim() === "") { i++; continue; }
    blocks.push({ type: "paragraph", text: parseInline(line) });
    i++;
  }
  return blocks;
}

export class MarkdownSource implements SourceAdapter {
  readonly name = "markdown";
  private filePath: string;
  constructor(filePath: string) { this.filePath = filePath; }
  async getPage(): Promise<IRPage> {
    const md = await readFile(this.filePath, "utf8");
    const firstH1 = /^#\s+(.*)$/m.exec(md);
    return {
      title: firstH1 ? firstH1[1].trim() : basename(this.filePath).replace(/\.md$/i, ""),
      blocks: markdownToIR(md),
      sourceId: this.filePath,
    };
  }
}
