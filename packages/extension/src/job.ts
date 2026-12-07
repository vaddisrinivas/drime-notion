/// <reference types="chrome" />
/** Tree-migration job page. Opened by the popup in its own tab, so the job
 *  survives the popup closing. Holds a long-lived Port to the worker (which
 *  also keeps the MV3 service worker alive) and renders live progress. */
import type { JobOut } from "./background.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const input = params.get("src") ?? "";
const dryRun = params.get("dry") === "1";

const logEl = $<HTMLDivElement>("log");
const stats = $<HTMLDivElement>("stats");
const result = $<HTMLDivElement>("result");
const startBtn = $<HTMLButtonElement>("start");
const cancelBtn = $<HTMLButtonElement>("cancel");

$("title").textContent = dryRun ? "Tree migration — dry run (read-only)" : "Tree migration — Notion → Drime";
$("src").textContent = input;
stats.textContent = "Ready.";

function line(text: string, cls = "") {
  const d = document.createElement("div");
  d.textContent = text;
  if (cls) d.className = cls;
  logEl.append(d);
  logEl.scrollTop = logEl.scrollHeight;
}

let port: chrome.runtime.Port | undefined;

startBtn.addEventListener("click", () => {
  if (!input) { line("No source given.", "err"); return; }
  startBtn.disabled = true;
  cancelBtn.disabled = false;
  stats.textContent = "Working…";
  port = chrome.runtime.connect({ name: "job" });
  port.onMessage.addListener((m: JobOut) => {
    if (m.type === "progress") {
      const e = m.event;
      const pad = "  ".repeat(e.depth);
      if (e.type === "page") {
        line(`${pad}• ${e.title}`);
        stats.textContent = `${e.pages} page(s) · ${e.databases} database(s) · ${e.rows} row(s) — current: ${e.title}`;
      } else line(`${pad}${e.type === "warn" ? "⚠ " : ""}${e.line}`, e.type === "warn" ? "warn" : "");
    } else if (m.type === "done") {
      const r = m.result;
      cancelBtn.disabled = true;
      stats.textContent = `${r.cancelled ? "Cancelled" : r.dryRun ? "Dry run complete" : "Done"}: ${r.pages} page(s) · ${r.databases} database(s) · ${r.rows} row(s) · ${r.rowBodies} row bodies`
        + (r.blocksIsolated ? ` · ${r.blocksIsolated} block(s) filtered` : "") + (r.failures.length ? ` · ${r.failures.length} failure(s)` : "");
      stats.className = r.cancelled || r.failures.length ? "warn" : "ok";
      for (const f of r.failures) line(`✗ ${f.title}: ${f.reason}`, "err");
      if (r.rootUrl) {
        const a = document.createElement("a"); a.href = r.rootUrl; a.target = "_blank"; a.textContent = `Open in Drime: ${r.rootUrl}`;
        result.replaceChildren(a);
      }
      port?.disconnect();
    } else if (m.type === "error") {
      cancelBtn.disabled = true;
      stats.textContent = "Failed"; stats.className = "err";
      line(`✗ ${m.error}`, "err");
      port?.disconnect();
    }
  });
  port.onDisconnect.addListener(() => { cancelBtn.disabled = true; });
  port.postMessage({ action: "start", input, dryRun });
});

cancelBtn.addEventListener("click", () => {
  port?.postMessage({ action: "cancel" });
  cancelBtn.disabled = true;
  line("Cancelling after the current step…", "warn");
});

// Dry runs are read-only, so start immediately; real migrations wait for a click.
if (dryRun) startBtn.click();
