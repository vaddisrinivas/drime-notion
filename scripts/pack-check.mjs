#!/usr/bin/env node
// Verifies what `npm pack` would publish: JavaScript only (no .ts sources that
// Node refuses to type-strip inside node_modules), bin targets present with a
// shebang, no secrets/tests. Does not publish. Use `--tarballs <dir>` to also
// write the .tgz files there (used by the npm install smoke test).
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outIdx = process.argv.indexOf("--tarballs");
const outDir = outIdx > 0 ? path.resolve(process.argv[outIdx + 1]) : null;
if (outDir) mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [path.join(root, "scripts/build-packages.mjs")], { stdio: "inherit" }); // prepack is skipped below, so build here
let failed = false;
const fail = (m) => { console.error("  FAIL " + m); failed = true; };

for (const pkg of ["core", "cli", "mcp"]) {
  const dir = path.join(root, "packages", pkg);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const args = ["pack", "--json", "--ignore-scripts", ...(outDir ? ["--pack-destination", outDir] : ["--dry-run"])];
  const raw = execFileSync("npm", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const info = JSON.parse(raw)[0];
  const files = info.files.map((f) => f.path);
  console.log(`${manifest.name}@${manifest.version}  ${files.length} files, ${(info.size / 1024).toFixed(0)} kB packed`);
  const ts = files.filter((f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f));
  if (ts.length) fail(`ships TypeScript sources: ${ts.slice(0, 5).join(", ")}`);
  if (files.some((f) => /(^|\/)\.env|\.test\./.test(f))) fail("ships .env or test files");
  for (const bin of Object.values(manifest.bin ?? {})) {
    if (!files.includes(String(bin).replace(/^\.\//, ""))) fail(`bin target missing: ${bin}`);
    else if (!readFileSync(path.join(dir, String(bin)), "utf8").startsWith("#!/usr/bin/env node\n")) fail(`bin lacks shebang: ${bin}`);
  }
  if (manifest.exports?.["."]?.import && !files.includes(manifest.exports["."].import.replace(/^\.\//, ""))) fail("exports.import missing");
  for (const k of ["license", "repository", "engines", "description"]) if (!manifest[k]) fail(`package.json missing ${k}`);
  if (!files.includes("LICENSE") && pkg !== "mcp") fail("LICENSE not packed");
}
if (failed) process.exit(1);
console.log("pack check OK");
