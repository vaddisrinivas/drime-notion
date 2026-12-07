/**
 * HTML -> PDF without a hard dependency. In order of preference:
 *   1. the `playwright` (or `playwright-core`) package, if resolvable from the
 *      current project or this repo;
 *   2. a Chromium that Playwright already downloaded (~/Library/Caches/ms-playwright,
 *      ~/.cache/ms-playwright, %LOCALAPPDATA%\ms-playwright, or PLAYWRIGHT_BROWSERS_PATH),
 *      driven directly with `--headless --print-to-pdf`;
 *   3. an explicit browser binary in DRIME_NOTION_CHROME.
 * If none is found, `findPdfRenderer()` returns null and the caller prints how
 * to install one. Nothing is downloaded by this module.
 */
import { existsSync, readdirSync, writeFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir, platform } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";

export type PdfRenderer = { kind: "playwright" | "chromium"; detail: string; render(html: string, outPath: string): Promise<void> };

export const PDF_HELP = "PDF export needs a headless Chromium. Install one with:\n  npm i -D playwright && npx playwright install chromium\n(or set DRIME_NOTION_CHROME=/path/to/chrome).";

function resolvePlaywright(): string | null {
  for (const base of [join(process.cwd(), "package.json"), import.meta.url]) {
    const req = createRequire(base);
    for (const name of ["playwright", "playwright-core"]) {
      try { return req.resolve(name); } catch { /* next */ }
    }
  }
  return null;
}

function browserCacheDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") dirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const h = homedir();
  if (platform() === "darwin") dirs.push(join(h, "Library", "Caches", "ms-playwright"));
  else if (platform() === "win32") dirs.push(join(process.env.LOCALAPPDATA ?? join(h, "AppData", "Local"), "ms-playwright"));
  else dirs.push(join(h, ".cache", "ms-playwright"));
  return dirs.filter((d) => existsSync(d));
}

/** Locate a Playwright-downloaded Chromium (headless shell preferred). */
export function findPlaywrightChromium(): string | null {
  const exe = platform() === "win32" ? ".exe" : "";
  for (const dir of browserCacheDirs()) {
    const entries = readdirSync(dir);
    const rev = (n: string) => Number(/-(\d+)$/.exec(n)?.[1] ?? 0);
    const shells = entries.filter((e) => /^chromium_headless_shell-\d+$/.test(e)).sort((a, b) => rev(b) - rev(a));
    const fulls = entries.filter((e) => /^chromium-\d+$/.test(e)).sort((a, b) => rev(b) - rev(a));
    for (const s of shells) {
      const root = join(dir, s);
      for (const sub of readdirSync(root).filter((x) => x.startsWith("chrome-headless-shell"))) {
        const p = join(root, sub, `chrome-headless-shell${exe}`);
        if (existsSync(p)) return p;
      }
    }
    for (const f of fulls) {
      const root = join(dir, f);
      for (const sub of readdirSync(root).filter((x) => x.startsWith("chrome-"))) {
        const cands = [
          join(root, sub, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          join(root, sub, "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(root, sub, "chrome"), join(root, sub, "chrome.exe"),
        ];
        const hit = cands.find((c) => existsSync(c) && statSync(c).isFile());
        if (hit) return hit;
      }
    }
  }
  return null;
}

function chromiumRenderer(bin: string): PdfRenderer {
  return {
    kind: "chromium",
    detail: bin,
    async render(html, outPath) {
      const dir = mkdtempSync(join(tmpdir(), "drime-notion-pdf-"));
      try {
        const file = join(dir, "page.html");
        writeFileSync(file, html);
        const args = ["--headless", "--disable-gpu", "--no-pdf-header-footer", "--hide-scrollbars", "--disable-extensions", "--no-first-run",
          `--user-data-dir=${join(dir, "profile")}`, `--print-to-pdf=${outPath}`, pathToFileURL(file).href];
        if (platform() === "linux" && process.getuid?.() === 0) args.unshift("--no-sandbox");
        await new Promise<void>((resolve, reject) => {
          execFile(bin, args, { timeout: 120_000 }, (err) => (err && !existsSync(outPath) ? reject(err) : resolve()));
        });
        if (!existsSync(outPath)) throw new Error("Chromium did not produce a PDF");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

export async function findPdfRenderer(): Promise<PdfRenderer | null> {
  const pw = resolvePlaywright();
  if (pw) {
    try {
      const mod: any = await import(pathToFileURL(pw).href);
      const chromium = mod.chromium ?? mod.default?.chromium;
      let exe = "";
      try { exe = chromium?.executablePath?.() ?? ""; } catch { exe = ""; }
      if (chromium && exe && existsSync(exe)) {
        return {
          kind: "playwright", detail: pw,
          async render(html, outPath) {
            const browser = await chromium.launch();
            try {
              const page = await browser.newPage();
              await page.setContent(html, { waitUntil: "load" });
              await page.pdf({ path: outPath, format: "A4", printBackground: true, margin: { top: "16mm", bottom: "16mm", left: "14mm", right: "14mm" } });
            } finally { await browser.close(); }
          },
        };
      }
    } catch { /* fall through to a bare Chromium */ }
  }
  const env = process.env.DRIME_NOTION_CHROME;
  if (env && existsSync(env)) return chromiumRenderer(env);
  const bin = findPlaywrightChromium();
  return bin ? chromiumRenderer(bin) : null;
}

/** Page count of a PDF (counts /Type /Page objects; good enough for checks). */
export function pdfPageCount(bytes: Uint8Array): number {
  const s = new TextDecoder("latin1").decode(bytes);
  return (s.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
}
