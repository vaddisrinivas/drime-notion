/// <reference types="chrome" />
/**
 * Extension service worker — the extension's I/O shell over @drime-notion/core.
 *
 * Why this works where a plain web page can't:
 *   • Notion: host_permissions grant cross-origin fetch to api.notion.com (no CORS wall).
 *   • Drime:  the worker runs at a chrome-extension:// origin, NOT app.drime.cloud,
 *             so Laravel Sanctum does not force its stateful/CSRF path — the Bearer
 *             token is honoured exactly as it is from Node in the CLI.
 *
 * The transform itself (Notion/Drime <-> IR) is the identical core code the CLI runs.
 */
import {
  NotionClient, NotionSource, NotionTarget,
  DrimeClient, DrimeSource, DrimeTarget,
} from "@drime-notion/core";

type MoveMsg = {
  action: "move";
  from: "notion" | "drime";
  to: "notion" | "drime";
  id: string;              // Notion page id OR Drime note uuid
  parent?: string;         // Notion parent page id (required when to === "notion")
  notionToken?: string;
  drimeToken?: string;
  drimeWorkspaceId?: number;
};

async function move(msg: MoveMsg): Promise<string> {
  const notion = () => new NotionClient({ token: msg.notionToken ?? "" });
  const drime = () => new DrimeClient({ token: msg.drimeToken ?? "", workspaceId: msg.drimeWorkspaceId ?? 0 });

  if (msg.to === "drime") {
    const page = await new NotionSource(notion()).getPage(msg.id);
    return (await new DrimeTarget(drime()).writePage(page)).url;
  }
  if (!msg.parent) throw new Error("Notion target needs a parent page id");
  const page = await new DrimeSource(drime()).getPage(msg.id);
  return (await new NotionTarget(notion(), msg.parent).writePage(page)).url;
}

chrome.runtime.onMessage.addListener((msg: MoveMsg, _sender, sendResponse) => {
  if (msg?.action !== "move") return;
  move(msg)
    .then((url) => sendResponse({ ok: true, url }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true; // keep the channel open for the async reply
});
