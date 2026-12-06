/// <reference types="chrome" />
/** Popup UI — gathers inputs + stored tokens, then hands the job to the
 *  background worker (which does all network I/O over @drime-notion/core). */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dir = $<HTMLSelectElement>("dir");
const parent = $<HTMLInputElement>("parent");
const parentLabel = $<HTMLLabelElement>("parentLabel");
const out = $<HTMLDivElement>("out");

function syncParent() {
  const toNotion = dir.value.endsWith(":notion");
  parent.style.display = parentLabel.style.display = toNotion ? "block" : "none";
}
dir.addEventListener("change", syncParent);
syncParent();

$<HTMLButtonElement>("go").addEventListener("click", async () => {
  const [from, to] = dir.value.split(":") as ["notion" | "drime", "notion" | "drime"];
  const id = $<HTMLInputElement>("id").value.trim();
  if (!id) { out.textContent = "Enter a source id."; return; }
  out.textContent = "Working…";

  // Tokens live in chrome.storage (set in an options page — not in source).
  const { notionToken, drimeToken, drimeWorkspaceId } = await chrome.storage.local.get([
    "notionToken", "drimeToken", "drimeWorkspaceId",
  ]);

  chrome.runtime.sendMessage(
    { action: "move", from, to, id, parent: parent.value.trim() || undefined, notionToken, drimeToken, drimeWorkspaceId },
    (res) => {
      if (chrome.runtime.lastError) { out.textContent = "Error: " + chrome.runtime.lastError.message; return; }
      out.textContent = res?.ok ? "✓ " + res.url : "Error: " + (res?.error ?? "unknown");
    },
  );
});
