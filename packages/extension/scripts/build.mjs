#!/usr/bin/env node
/**
 * Build the extension.
 *   node scripts/build.mjs            -> dist/          (Chrome; Edge loads the same build)
 *   node scripts/build.mjs firefox    -> dist-firefox/  (Firefox MV3 manifest)
 */
import { build } from "esbuild";
import { rm, mkdir, cp, readFile, writeFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const browser = process.argv[2] === "firefox" ? "firefox" : "chrome";
const out = join(root, browser === "firefox" ? "dist-firefox" : "dist");

await rm(out, { recursive: true, force: true });
await mkdir(join(out, "icons"), { recursive: true });
await build({
  entryPoints: ["background", "popup", "options", "job"].map((n) => join(root, "src", `${n}.ts`)),
  bundle: true, format: "esm", outdir: out, logLevel: "warning",
  // Bundle core from source: no dependency on packages/core/dist being built.
  alias: { "@drime-notion/core": join(root, "..", "core", "src", "index.ts") },
  target: browser === "firefox" ? ["firefox115"] : ["chrome110"],
});
for (const f of ["popup.html", "options.html", "job.html"]) await cp(join(root, "src", f), join(out, f));
for (const f of await readdir(join(root, "icons"))) if (f.endsWith(".png")) await cp(join(root, "icons", f), join(out, "icons", f));

const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
if (browser === "firefox") {
  // Firefox MV3 runs background *scripts* (non-persistent event page), not service workers.
  manifest.background = { scripts: ["background.js"], type: "module" };
  manifest.browser_specific_settings = {
    gecko: {
      id: "drime-notion@thetechcruise.com",
      strict_min_version: "140.0",
      data_collection_permissions: { required: ["none"] },
    },
    // data_collection_permissions landed in Firefox for Android 142.
    gecko_android: { strict_min_version: "142.0" },
  };
}
await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`built ${browser} -> ${out}`);
