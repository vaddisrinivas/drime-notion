import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseMarkdown, type IRPage, type SourceAdapter } from "../../../core/src/index.ts";

/** Markdown file -> IR page (the full GFM/Obsidian converter lives in core/formats).
 *  For folders, wikilinks and local images use `import-files --from markdown|obsidian`. */
export { markdownToIR } from "../../../core/src/index.ts";

export class MarkdownSource implements SourceAdapter {
  readonly name = "markdown";
  private filePath: string;
  constructor(filePath: string) { this.filePath = filePath; }
  async getPage(): Promise<IRPage> {
    const md = await readFile(this.filePath, "utf8");
    const { frontMatter, blocks } = parseMarkdown(md);
    const fmTitle = typeof frontMatter?.title === "string" ? frontMatter.title : undefined;
    const h1 = blocks.find((b) => b.type === "heading" && b.level === 1);
    const title = fmTitle ?? (h1 ? (h1.text ?? []).map((t) => t.text).join("") : basename(this.filePath).replace(/\.md$/i, ""));
    const icon = typeof frontMatter?.icon === "string" ? frontMatter.icon : undefined;
    return { title, blocks, sourceId: this.filePath, ...(icon ? { icon } : {}) };
  }
}
