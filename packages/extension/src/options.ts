/// <reference types="chrome" />
/** Options page — reads/writes the three credentials in chrome.storage.local.
 *  No token ever touches the bundle or leaves the browser except as a direct
 *  Notion/Drime API call from the background worker. */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drimeToken = $<HTMLInputElement>("drimeToken");
const drimeWorkspaceId = $<HTMLInputElement>("drimeWorkspaceId");
const notionToken = $<HTMLInputElement>("notionToken");
const status = $<HTMLSpanElement>("status");

// Load existing values.
chrome.storage.local.get(["drimeToken", "drimeWorkspaceId", "notionToken"]).then((s) => {
  if (s.drimeToken) drimeToken.value = s.drimeToken;
  if (s.notionToken) notionToken.value = s.notionToken;
  drimeWorkspaceId.value = String(s.drimeWorkspaceId ?? 0);
});

$<HTMLButtonElement>("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    drimeToken: drimeToken.value.trim(),
    notionToken: notionToken.value.trim(),
    drimeWorkspaceId: Number(drimeWorkspaceId.value) || 0,
  });
  status.textContent = "✓ saved";
  setTimeout(() => (status.textContent = ""), 1500);
});
