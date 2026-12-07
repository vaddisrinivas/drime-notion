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

## Features

- **Page mode** — move one page, both directions: Notion → Drime and Drime → Notion.
- **Whole-tree mode** — Notion → Drime recursively: every sub-page becomes a nested Drime note,
  every Notion database becomes a real Drime database (schema + rows + values), and database
  rows that have their own page body carry it over as the row's note.
- **Paste a URL or id** — auto-detects the source:
  - `*.notion.site/…` or `notion.so/…` URL (or a 32-hex id) → Notion source
  - `app.drime.cloud/dpages/<uuid>` URL (or a bare dashed uuid) → Drime source
- **Active-tab prefill** — open the popup on a Notion or Drime page and the source is filled in.
- **Published pages without a token** — a `*.notion.site` URL is read via Notion's public
  page API (`NotionPublicSource`), no integration needed.
- **Live progress + Cancel** — tree migrations run in a dedicated tab (`job.html`) with a live
  log (page count, current title, databases, rows) and a Cancel button. **Dry run** reads the
  whole tree and counts pages / databases / rows without writing anything.
- **Test connection** — the Settings page checks each credential (Drime `GET /v1/notes`,
  Notion `GET /v1/users/me`) and shows ✓/✗ per service.

## Build & load

```bash
npm install                 # from repo root (links @drime-notion/core)
npm run build -w @drime-notion/extension
```

`dist/` then holds everything Chrome needs (`manifest.json`, `background.js`, `popup.*`,
`options.*`, `job.*`, `icons/`). In Chrome: `chrome://extensions` → enable **Developer mode** →
**Load unpacked** → pick `packages/extension/dist`. After a rebuild, hit the reload icon on the card.

## Setup

Open the extension's **Settings** (popup → Settings, or right-click the icon → Options):

| Field | Where to get it | Needed for |
|---|---|---|
| Drime API token | app.drime.cloud → Settings → Developers | any write to Drime; reading Drime pages |
| Drime workspace id | `0` = personal | which workspace new notes land in |
| Notion integration token | notion.so/my-integrations → internal integration; share the pages/databases with it | private Notion pages; Drime → Notion writes |

Tokens are kept in `chrome.storage.local` only and sent straight to Notion / Drime from the
background worker. The Settings page never shows a saved token back — only `••••••••abcd`.
Leave a field blank to keep the saved value; **Clear tokens** removes both. Click
**Test connection** to verify.

## Modes

| Mode | Direction | Source | Notes |
|---|---|---|---|
| Page | Notion → Drime | Notion API (token) or public page (no token) | single page, body + icon/cover |
| Page | Drime → Notion | Drime | needs a Notion parent page URL/id shared with your integration |
| Whole tree | Notion → Drime | Notion API, or public `*.notion.site` scrape | sub-pages (max depth 8), databases, row bodies, images re-hosted on Drime |

Source choice for Notion: a published `*.notion.site` URL always uses the public reader; any other
Notion URL/id uses the official API when a Notion token is saved, otherwise the public reader on
`www.notion.so` (works only for pages shared to the web).

Whole-tree mode opens `job.html` in a new tab. Real migrations wait for you to click **Start**;
dry runs start immediately. Keep that tab open until it finishes — it holds the Port that keeps
the MV3 service worker alive. Closing the tab cancels the job after the current step.

If Drime's security filter (Cloudflare WAF) rejects a page body, the offending block(s) are found by
bisection and replaced with a notice linking to the original; the rest of the page imports.

## Session mode (experimental)

Settings → *Use my logged-in Drime session instead of a token*. The worker then fetches
`https://app.drime.cloud/sanctum/csrf-cookie`, reads the `XSRF-TOKEN` cookie via `chrome.cookies`,
and sends it as `X-XSRF-TOKEN` with `credentials: "include"` and **no** `Authorization` header.
Because core's `DrimeClient` only speaks Bearer, this is a `fetch` wrapper installed only inside the
service worker, only for `app.drime.cloud` requests, and only while the toggle is on
(`src/drime-session.ts`). **Not verified end-to-end** — Sanctum may not treat a
`chrome-extension://` origin as a stateful SPA domain. If Test connection fails, turn it off and use
an API token.

## Permissions

| Permission | Why |
|---|---|
| `storage` | save tokens and settings locally |
| `activeTab` | read the current tab's URL to prefill the source when you open the popup |
| `cookies` | session mode only: read Drime's `XSRF-TOKEN` cookie |
| `https://api.notion.com/*` | official Notion API (read pages/databases, write pages) |
| `https://www.notion.so/*`, `https://*.notion.site/*` | public page reader (`/api/v3/loadPageChunk`, `/api/v3/queryCollection`) |
| `https://app.drime.cloud/*` | Drime Pages API |

## Limitations

- Whole-tree mode is Notion → Drime only; Drime → Notion is single-page.
- Drime → Notion writes the page body; Notion databases inside a Drime page are not recreated.
- Progress lives in memory: no resume. Re-running a tree migration after a cancel/crash creates new
  notes (the CLI's `migrate --manifest` supports resume).
- Notion's public reader is an unofficial endpoint and may change; pages must be shared to the web.
- Long trees are slow by design (≈250 ms politeness delay per call, plus Drime rate-limit backoff).
- Session mode is experimental (see above).

## Development

- `src/background.ts` — service worker: message router, single-page move, connection test, tree job over a Port.
- `src/migrate.ts` — browser-safe port of `packages/cli/src/migrate.ts` (in-memory, cancelable, `dryRun`).
- `src/parse.ts` — URL/id detection (pure; shared by popup, job page, worker).
- `src/drime-session.ts` — experimental session-mode `fetch` wrapper.
- `src/popup.*`, `src/options.*`, `src/job.*` — UI pages.
