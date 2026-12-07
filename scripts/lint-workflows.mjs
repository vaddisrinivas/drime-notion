#!/usr/bin/env node
// Parses every workflow / action YAML (always), then runs actionlint when it is
// installed (brew install actionlint). Exit non-zero on any problem.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [];
const add = (dir, re) => { const d = path.join(root, dir); if (existsSync(d)) for (const f of readdirSync(d)) if (re.test(f)) files.push(path.join(d, f)); };
add(".github/workflows", /\.ya?ml$/);
add(".github/ISSUE_TEMPLATE", /\.ya?ml$/);
add(".github", /^(dependabot|release-please-config)\.ya?ml$/);
for (const f of ["action.yml", "release-please-config.json", ".release-please-manifest.json"]) if (existsSync(path.join(root, f))) files.push(path.join(root, f));

let bad = 0;
for (const f of files) {
  try {
    const txt = readFileSync(f, "utf8");
    if (f.endsWith(".json")) JSON.parse(txt); else parse(txt, { strict: true, uniqueKeys: true });
    console.log("ok   " + path.relative(root, f));
  } catch (e) { bad++; console.error("FAIL " + path.relative(root, f) + ": " + e.message); }
}

const wf = files.filter((f) => f.includes(`${path.sep}workflows${path.sep}`));
const al = spawnSync("actionlint", ["-color=false", ...wf], { cwd: root, encoding: "utf8" });
if (al.error) console.log("actionlint not installed - YAML parse only");
else { process.stdout.write(al.stdout + al.stderr); if (al.status !== 0) bad++; else console.log("actionlint: clean"); }
process.exit(bad ? 1 : 0);
