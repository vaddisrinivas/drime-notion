# @drime-notion/extension

Chrome MV3 extension — the second shell over [`@drime-notion/core`](../core). Same
engine as the CLI; only the I/O layer differs.

[![drime-notion demo](../../demo/drime-notion-demo.gif)](../../demo/drime-notion-demo.mp4)

> **[▶ Watch with audio (54s)](../../demo/drime-notion-demo.mp4)** — the shared engine this extension runs on, in action. ([project README](../../README.md))

## Why an extension (and not a website)

A plain web page can't do this:

- **Notion** (`api.notion.com`) has no CORS headers for browser callers → a page's `fetch` is blocked.
- **Drime** rich-page writes go through Laravel **Sanctum**; from the `app.drime.cloud` origin it forces the stateful/CSRF path and ignores a Bearer token (419).

The extension's **background service worker** sidesteps both:

- `host_permissions` grant cross-origin `fetch` to Notion → no CORS wall.
- The worker runs at a `chrome-extension://` origin, so Sanctum does **not** force CSRF → the Bearer token works exactly as it does from Node.

So the exact `NotionSource → IR → DrimeTarget` path the CLI runs works here, one click from inside either app.

## Build & load

```bash
npm install                 # from repo root (links @drime-notion/core)
npm run build -w @drime-notion/extension
```

Then in Chrome: `chrome://extensions` → enable Developer mode → **Load unpacked** → pick `packages/extension/dist`.

## Status (scaffold)

Working: popup → background worker → core adapters (`move` both directions).

Not built yet:
- **Options page** to save tokens into `chrome.storage` (today you'd set them via the service-worker console). OAuth flow replaces manual tokens later.
- **Session mode** for Drime (reuse the logged-in cookie + `X-XSRF-TOKEN` instead of a token) — proven viable, not wired.
- Tree **migrate** (sub-pages + databases) — the CLI has it; the extension does single pages so far.
