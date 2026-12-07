/// <reference types="chrome" />
/** Options page — reads/writes credentials in chrome.storage.local and asks the
 *  background worker to verify them. Saved token values are never rendered back
 *  into the page except as a masked hint (last 4 chars). */

export {}; // module scope (avoid clashing with window.status)
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drimeToken = $<HTMLInputElement>("drimeToken");
const drimeWorkspaceId = $<HTMLInputElement>("drimeWorkspaceId");
const drimeSessionMode = $<HTMLInputElement>("drimeSessionMode");
const notionToken = $<HTMLInputElement>("notionToken");
const status = $<HTMLSpanElement>("status");
const results = $<HTMLDivElement>("results");

const mask = (t?: string) => (t ? `saved: ••••••••${t.slice(-4)}` : "not set");

async function load() {
  const s = await chrome.storage.local.get(["drimeToken", "drimeWorkspaceId", "notionToken", "drimeSessionMode"]);
  drimeToken.value = ""; notionToken.value = "";
  $("drimeSaved").textContent = mask(s.drimeToken);
  $("notionSaved").textContent = mask(s.notionToken);
  drimeWorkspaceId.value = String(s.drimeWorkspaceId ?? 0);
  drimeSessionMode.checked = !!s.drimeSessionMode;
}
load();

function flash(text: string) {
  status.textContent = text;
  setTimeout(() => (status.textContent = ""), 1800);
}

async function save() {
  const patch: Record<string, unknown> = {
    drimeWorkspaceId: Number(drimeWorkspaceId.value) || 0,
    drimeSessionMode: drimeSessionMode.checked,
  };
  // Blank = keep the saved value (we never echo it back into the field).
  if (drimeToken.value.trim()) patch.drimeToken = drimeToken.value.trim();
  if (notionToken.value.trim()) patch.notionToken = notionToken.value.trim();
  await chrome.storage.local.set(patch);
  await load();
}

$<HTMLButtonElement>("save").addEventListener("click", async () => { await save(); flash("✓ saved"); });

$<HTMLButtonElement>("clear").addEventListener("click", async () => {
  await chrome.storage.local.remove(["drimeToken", "notionToken"]);
  await load();
  flash("tokens cleared");
});

$<HTMLButtonElement>("test").addEventListener("click", async () => {
  await save(); // test what's in the form
  results.textContent = "Testing…";
  const r = await chrome.runtime.sendMessage({ action: "test" });
  results.replaceChildren();
  if (!r || r.error) { results.textContent = "Error: " + (r?.error ?? chrome.runtime.lastError?.message ?? "no response"); return; }
  for (const [name, c] of [["Drime", r.drime], ["Notion", r.notion]] as const) {
    const d = document.createElement("div");
    d.className = c.ok ? "ok" : "bad";
    d.textContent = `${c.ok ? "✓" : "✗"} ${name}: ${c.detail}`;
    results.append(d);
  }
});
