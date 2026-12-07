/// <reference types="chrome" />
/** Popup UI — detects the source (pasted URL/id or the active tab), then either
 *  runs a single-page move via the background worker, or opens job.html for a
 *  whole-tree migration (so closing the popup doesn't kill the job). */
import { parseSource, type ParsedSource } from "./parse.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const srcIn = $<HTMLInputElement>("src");
const detected = $<HTMLDivElement>("detected");
const mode = $<HTMLSelectElement>("mode");
const parentWrap = $<HTMLDivElement>("parentWrap");
const parentIn = $<HTMLInputElement>("parent");
const dryWrap = $<HTMLDivElement>("dryWrap");
const dryRun = $<HTMLInputElement>("dryRun");
const go = $<HTMLButtonElement>("go");
const out = $<HTMLDivElement>("out");
const warn = $<HTMLDivElement>("warn");

$("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());

let settings: { drimeToken?: string; notionToken?: string; drimeSessionMode?: boolean } = {};
let parsed: ParsedSource | null = null;

function describe(p: ParsedSource | null): string {
  if (!p) return srcIn.value.trim() ? "✗ not a Notion or Drime page URL/id" : "";
  if (p.kind === "drime") return `Drime page ${p.id} → Notion`;
  return `Notion page ${p.id.replace(/-/g, "")} → Drime ${p.published ? "(published site, no token needed)" : settings.notionToken ? "(Notion API)" : "(public notion.so)"}`;
}

function sync() {
  parsed = parseSource(srcIn.value);
  detected.textContent = describe(parsed);
  detected.className = parsed ? "ok" : "bad";
  const toNotion = parsed?.kind === "drime";
  if (toNotion && mode.value === "tree") mode.value = "page";
  (mode.querySelector('option[value="tree"]') as HTMLOptionElement).disabled = toNotion;
  parentWrap.style.display = toNotion ? "block" : "none";
  dryWrap.style.display = mode.value === "tree" ? "flex" : "none";
  go.textContent = mode.value === "tree" ? (dryRun.checked ? "Open dry run" : "Open tree migration") : "Transfer";

  // Missing-credentials hints.
  const hasDrime = !!settings.drimeToken || !!settings.drimeSessionMode;
  const msgs: string[] = [];
  if (!hasDrime && !(mode.value === "tree" && dryRun.checked)) msgs.push("No Drime token set.");
  if (toNotion && !settings.notionToken) msgs.push("No Notion token set.");
  if (parsed?.kind === "notion" && !parsed.published && !settings.notionToken) msgs.push("No Notion token: only publicly shared pages will load.");
  warn.style.display = msgs.length ? "block" : "none";
  warn.innerHTML = "";
  if (msgs.length) {
    warn.append(msgs.join(" ") + " ");
    const a = document.createElement("a"); a.textContent = "Open Settings";
    a.addEventListener("click", () => chrome.runtime.openOptionsPage());
    warn.append(a);
  }
}

srcIn.addEventListener("input", sync);
mode.addEventListener("change", sync);
dryRun.addEventListener("change", sync);

async function init() {
  settings = await chrome.storage.local.get(["drimeToken", "notionToken", "drimeSessionMode"]);
  // Prefill from the active tab when it is a Notion or Drime page ("activeTab").
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && parseSource(tab.url)) srcIn.value = tab.url;
  } catch { /* no tab access */ }
  sync();
}
init();

go.addEventListener("click", async () => {
  sync();
  if (!parsed) { out.textContent = "Enter a Notion or Drime page URL/id."; return; }

  if (mode.value === "tree") {
    const q = new URLSearchParams({ src: srcIn.value.trim(), dry: dryRun.checked ? "1" : "0" });
    await chrome.tabs.create({ url: chrome.runtime.getURL(`job.html?${q}`) });
    window.close();
    return;
  }

  go.disabled = true;
  out.className = "muted";
  out.textContent = "Working…";
  chrome.runtime.sendMessage(
    { action: "move", id: srcIn.value.trim(), parent: parentIn.value.trim() || undefined },
    (res) => {
      go.disabled = false;
      if (chrome.runtime.lastError) { out.className = "bad"; out.textContent = "Error: " + chrome.runtime.lastError.message; return; }
      if (res?.ok) {
        out.className = "ok"; out.textContent = "✓ ";
        const a = document.createElement("a"); a.textContent = res.url; a.href = res.url; a.target = "_blank";
        out.append(a);
      } else { out.className = "bad"; out.textContent = "Error: " + (res?.error ?? "unknown"); }
    },
  );
});
