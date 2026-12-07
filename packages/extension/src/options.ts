/// <reference types="chrome" />
/** Options page — reads/writes credentials in chrome.storage.local and asks the
 *  background worker to verify them. Saved token values are never rendered back
 *  into the page (not even partially). */

export {}; // module scope (avoid clashing with window.status)
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drimeToken = $<HTMLInputElement>("drimeToken");
const drimeWorkspaceId = $<HTMLInputElement>("drimeWorkspaceId");
const drimeSessionMode = $<HTMLInputElement>("drimeSessionMode");
const notionToken = $<HTMLInputElement>("notionToken");
const oauthClientId = $<HTMLInputElement>("notionOAuthClientId");
const oauthExchangeUrl = $<HTMLInputElement>("notionOAuthExchangeUrl");
const status = $<HTMLSpanElement>("status");
const results = $<HTMLDivElement>("results");

const mask = (t?: string) => (t ? "✓ saved (hidden)" : "not set");

async function load() {
  const s = await chrome.storage.local.get(["drimeToken", "drimeWorkspaceId", "notionToken", "drimeSessionMode", "notionOAuthClientId", "notionOAuthExchangeUrl", "notionWorkspaceName"]);
  drimeToken.value = ""; notionToken.value = "";
  $("drimeSaved").textContent = mask(s.drimeToken);
  $("notionSaved").textContent = mask(s.notionToken) + (s.notionToken && s.notionWorkspaceName ? ` — via OAuth: ${s.notionWorkspaceName}` : "");
  drimeWorkspaceId.value = String(s.drimeWorkspaceId ?? 0);
  drimeSessionMode.checked = !!s.drimeSessionMode;
  oauthClientId.value = s.notionOAuthClientId ?? "";
  oauthExchangeUrl.value = s.notionOAuthExchangeUrl ?? "";
}
load();
try { $("redirectUri").textContent = chrome.identity?.getRedirectURL("notion") ?? "(chrome.identity unavailable)"; } catch { /* no identity API */ }

function flash(text: string) {
  status.textContent = text;
  setTimeout(() => (status.textContent = ""), 1800);
}

async function save() {
  const patch: Record<string, unknown> = {
    drimeWorkspaceId: Number(drimeWorkspaceId.value) || 0,
    drimeSessionMode: drimeSessionMode.checked,
    notionOAuthClientId: oauthClientId.value.trim(),
    notionOAuthExchangeUrl: oauthExchangeUrl.value.trim(),
  };
  // Blank = keep the saved value (we never echo it back into the field).
  if (drimeToken.value.trim()) patch.drimeToken = drimeToken.value.trim();
  if (notionToken.value.trim()) { patch.notionToken = notionToken.value.trim(); patch.notionWorkspaceName = ""; }
  await chrome.storage.local.set(patch);
  await load();
}

$<HTMLButtonElement>("save").addEventListener("click", async () => { await save(); flash("✓ saved"); });

$<HTMLButtonElement>("clear").addEventListener("click", async () => {
  await chrome.storage.local.remove(["drimeToken", "notionToken", "notionWorkspaceName"]);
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
    d.id = `result-${name.toLowerCase()}`;
    d.className = c.ok ? "ok" : "bad";
    d.textContent = `${c.ok ? "✓" : "✗"} ${name}: ${c.detail}`;
    results.append(d);
  }
});

$<HTMLButtonElement>("oauthConnect").addEventListener("click", async () => {
  await save();
  const out = $<HTMLDivElement>("oauthResult");
  out.className = "muted"; out.textContent = "Opening Notion…";
  const r = await chrome.runtime.sendMessage({ action: "notionOAuth" });
  if (r?.ok) { out.className = "ok"; out.textContent = `✓ Connected${r.workspace ? ` to ${r.workspace}` : ""}`; await load(); }
  else { out.className = "bad"; out.textContent = "✗ " + (r?.error ?? "no response"); }
});
