#!/usr/bin/env node
// Builds publishable JavaScript for packages/core, packages/cli and packages/mcp.
//  - core: ESM bundle dist/index.js + .d.ts (tsc --emitDeclarationOnly)
//  - cli:  single-file bundle dist/cli.js (+ dist/server.js) with a node shebang.
//          @drime-notion/core is bundled in, so the CLI has zero runtime deps.
//  - mcp:  single-file bundle dist/server.js
// cli.ts discovers plugin commands with readdirSync(./commands) at runtime,
// which cannot work in a bundle. The `inline-commands` plugin below rewrites
// that loader at build time to a static import of every commands/*.ts, and
// fixes the package.json lookup used by `version`. cli.ts itself is untouched.
import { build } from "esbuild";
import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const p = (...a) => path.join(root, ...a);
const only = process.argv[2]; // optional: core | cli | mcp

const commandsDir = p("packages/cli/src/commands");
const commandFiles = existsSync(commandsDir)
  ? readdirSync(commandsDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("_")).sort()
  : [];

/** Replace cli.ts's runtime plugin loader + package.json lookup with bundle-safe versions. */
const inlineCommands = (sea = false) => ({
  name: "inline-commands",
  setup(b) {
    b.onLoad({ filter: /packages[\\/]cli[\\/]src[\\/]cli\.ts$/ }, (args) => {
      let src = readFileSync(args.path, "utf8").replace(/^#!.*\n/, "");
      const sig = "async function loadPlugins(): Promise<Map<string, Command>> {";
      if (!src.includes(sig)) throw new Error("build: cannot find loadPlugins() in cli.ts - update scripts/build-packages.mjs");
      const imports = commandFiles.map((f, i) => `import * as __cmd${i} from "./commands/${f}";`).join("\n");
      const list = commandFiles.map((_, i) => `__cmd${i}`).join(", ");
      src = `${imports}\n` + src.replace(sig,
        `async function loadPlugins(): Promise<Map<string, Command>> {\n` +
        `  const out = new Map<string, Command>();\n` +
        `  for (const mod of [${list}] as any[]) { const l: Command[] = mod.commands ?? (mod.command ? [mod.command] : []); for (const c of l) out.set(c.name, c); }\n` +
        `  return out;\n}\n` +
        `async function __devLoadPlugins(): Promise<Map<string, Command>> {`);
      // dist/cli.js sits next to ../package.json in the published tarball
      if (sea) {
        // Single-file executable: no package.json beside it, so embed the version.
        const v = JSON.parse(readFileSync(p("packages/cli/package.json"), "utf8")).version;
        const re = /JSON\.parse\(readFileSync\(new URL\("\.\.\/\.\.\/\.\.\/package\.json", import\.meta\.url\), "utf8"\)\)\.version/;
        if (!re.test(src)) throw new Error("build: cannot find the version lookup in cli.ts - update scripts/build-packages.mjs");
        src = src.replace(re, JSON.stringify(v));
      } else src = src.replace('"../../../package.json"', '"../package.json"');
      return { contents: src, loader: "ts" };
    });
  },
});

const shebang = "#!/usr/bin/env node\n";
const requireShim = `import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);`;
const common = { bundle: true, platform: "node", target: "node22", format: "esm", logLevel: "warning", legalComments: "none" };

/** esbuild keeps a source shebang AND emits our banner; leave exactly one. */
function singleShebang(file) {
  const s = readFileSync(file, "utf8").replace(/^(#!.*\n)(#!.*\n)+/, "$1");
  writeFileSync(file, s);
  chmodSync(file, 0o755);
}

if (!only || only === "core") {
  rmSync(p("packages/core/dist"), { recursive: true, force: true });
  await build({ ...common, platform: "neutral", entryPoints: [p("packages/core/src/index.ts")], outfile: p("packages/core/dist/index.js") });
  execFileSync(process.execPath, [p("node_modules/typescript/bin/tsc"), "-p", p("packages/core/tsconfig.build.json")], { stdio: "inherit" });
  console.log("core: dist/index.js + .d.ts");
}
if (!only || only === "cli") {
  rmSync(p("packages/cli/dist"), { recursive: true, force: true });
  const banner = { js: shebang + requireShim };
  await build({ ...common, entryPoints: { cli: p("packages/cli/src/cli.ts") }, outdir: p("packages/cli/dist"), plugins: [inlineCommands()], banner });
  await build({ ...common, entryPoints: { server: p("packages/cli/src/server.ts") }, outdir: p("packages/cli/dist"), banner });
  singleShebang(p("packages/cli/dist/cli.js"));
  singleShebang(p("packages/cli/dist/server.js"));
  console.log(`cli: dist/cli.js (+ ${commandFiles.length} inlined command module(s)), dist/server.js`);
}
if (only === "sea") {
  // CommonJS bundle for Node SEA (scripts/build-sea.sh). Not part of the default build.
  rmSync(p("build/sea"), { recursive: true, force: true });
  await build({
    ...common, format: "cjs", entryPoints: { cli: p("packages/cli/src/cli.ts") }, outdir: p("build/sea"), outExtension: { ".js": ".cjs" },
    plugins: [inlineCommands(true)], define: { "import.meta.url": "__importMetaUrl" },
    banner: { js: `var __importMetaUrl = require("node:url").pathToFileURL(__filename).href;` },
  });
  console.log("sea: build/sea/cli.cjs");
}
if ((!only || only === "mcp") && existsSync(p("packages/mcp/src/server.ts"))) {
  rmSync(p("packages/mcp/dist"), { recursive: true, force: true });
  await build({ ...common, entryPoints: { server: p("packages/mcp/src/server.ts") }, outdir: p("packages/mcp/dist"), banner: { js: shebang + requireShim } });
  singleShebang(p("packages/mcp/dist/server.js"));
  console.log("mcp: dist/server.js");
}
