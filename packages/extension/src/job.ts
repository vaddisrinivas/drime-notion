/// <reference types="chrome" />
/** Tree-migration job page. Opened by the popup in its own tab, so the job
 *  survives the popup closing. Holds a long-lived Port to the worker (which
 *  also keeps the MV3 service worker alive) and renders live progress.
 *  Progress is saved per root in chrome.storage.local, so a cancelled or
 *  crashed run resumes where it stopped (unless "Start fresh" is ticked). */
import type { JobOut } from "./background.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const input = params.get("src") ?? "";
const dryRun = params.get("dry") === "1";

const logEl = $<HTMLDivElement>("log");
const stats = $<HTMLDivElement>("stats");
const result = $<HTMLDivElement>("result");
const resume = $<HTMLDivElement>("resume");
const fresh = $<HTMLInputElement>("fresh");
const startBtn = $<HTMLButtonElement>("start");
const cancelBtn = $<HTMLButtonElement>("cancel");

$("title").textContent = dryRun ? "Tree migration — dry run (read-only)" : "Tree migration — Notion → Drime";
$("src").textContent = input;
stats.textContent = "Ready.";
if (dryRun) $("freshWrap").style.display = "none";

function line(text: string, cls = "") {
  const d = document.createElement("div");
  d.textContent = text;
  if (cls) d.className = cls;
  logEl.append(d);
  logEl.scrollTop = logEl.scrollHeight;
}

async function showSaved() {
  if (dryRun || !input) return;
  const p = await chrome.runtime.sendMessage({ action: "progress", input });
  resume.textContent = p?.entries ? `Saved progress: ${p.done}/${p.entries} item(s) done — a new run resumes from there.` : "No saved progress for this page.";
}
showSaved();

let port: chrome.runtime.Port | undefined;
const counts = { pages: 0, databases: 0, rows: 0 };

startBtn.addEventListener("click", () => {
  if (!input) { line("No source given.", "err"); return; }
  startBtn.disabled = true;
  fresh.disabled = true;
  cancelBtn.disabled = false;
  stats.textContent = "Working…";
  stats.className = "";
  stats.removeAttribute("data-state");
  result.replaceChildren();
  counts.pages = counts.databases = counts.rows = 0;
  port = chrome.runtime.connect({ name: "job" });
  port.onMessage.addListener((m: JobOut) => {
    if (m.type === "event") {
      const e = m.event;
      const pad = "depth" in e ? "  ".repeat(e.depth) : "";
      if (e.type === "page") {
        counts.pages++;
        line(`${pad}• ${e.title}${e.action === "skip" ? " (already done)" : e.action === "update" ? " (resumed)" : ""}`);
        stats.textContent = `${counts.pages} page(s) · ${counts.databases} database(s) · ${counts.rows} row(s) — current: ${e.title}`;
        stats.dataset.state = "running";
      } else if (e.type === "database") {
        counts.databases++; counts.rows += e.rows;
        line(`${pad}▦ ${e.title}: ${e.rows} row(s), ${e.rowBodies} with a page body`);
      } else if (e.type === "progress") {
        /* counts shown via page events */
      } else line(`${pad}${e.type === "warn" ? "⚠ " : ""}${e.line}`, e.type === "warn" ? "warn" : "");
    } else if (m.type === "done") {
      const r = m.result;
      cancelBtn.disabled = true;
      stats.textContent = `${r.cancelled ? "Cancelled" : r.dryRun ? "Dry run complete" : "Done"}: ${r.pages} page(s)`
        + (r.skipped ? ` (+${r.skipped} already done)` : "")
        + ` · ${r.databases} database(s) · ${r.rows} row(s) · ${r.rowBodies} row bodies`
        + (r.blocksIsolated ? ` · ${r.blocksIsolated} block(s) filtered` : "") + (r.failures.length ? ` · ${r.failures.length} failure(s)` : "");
      stats.className = r.cancelled || r.failures.length ? "warn" : "ok";
      stats.dataset.state = r.cancelled ? "cancelled" : "done";
      stats.dataset.result = JSON.stringify(r);
      for (const f of r.failures) line(`✗ ${f.title}: ${f.reason}`, "err");
      if (r.rootUrl && !r.dryRun) {
        const a = document.createElement("a"); a.id = "rootLink"; a.href = r.rootUrl; a.target = "_blank"; a.textContent = `Open in Drime: ${r.rootUrl}`;
        result.replaceChildren(a);
      }
      if (r.cancelled) line("Cancelled. Progress is saved — Start again to resume.", "warn");
      port?.disconnect();
      startBtn.disabled = false; fresh.disabled = false; fresh.checked = false;
      startBtn.textContent = r.cancelled ? "Resume" : "Run again";
      showSaved();
    } else if (m.type === "error") {
      cancelBtn.disabled = true;
      stats.textContent = "Failed"; stats.className = "err"; stats.dataset.state = "error";
      line(`✗ ${m.error}`, "err");
      port?.disconnect();
      startBtn.disabled = false; fresh.disabled = false;
      showSaved();
    }
  });
  port.onDisconnect.addListener(() => { cancelBtn.disabled = true; });
  port.postMessage({ action: "start", input, dryRun, fresh: fresh.checked });
});

cancelBtn.addEventListener("click", () => {
  port?.postMessage({ action: "cancel" });
  cancelBtn.disabled = true;
  line("Cancelling after the current step…", "warn");
});

// Dry runs are read-only, so start immediately; real migrations wait for a click.
if (dryRun) startBtn.click();
