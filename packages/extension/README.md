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
- **Resume** — tree progress is saved per root page in `chrome.storage.local` (the same ID map
  core's `migrateTree` uses everywhere). A cancelled or crashed run resumes where it stopped and
  reuses the notes it already created; tick **Start fresh** to ignore it.
- **Test connection** — the Settings page checks each credential (Drime `GET /users/me` — note
  `GET /v1/notes` answers `200 {notes: []}` even to anonymous callers, so it proves nothing —
  and Notion `GET /v1/users/me`) and shows ✓/✗ per service.
- **Notion OAuth (optional)** — connect with a Notion public integration instead of pasting a token
  (see below).

## Build & load

```bash
npm install                 # from repo root (links @drime-notion/core)
npm run build -w @drime-notion/extension
```

`dist/` then holds everything Chrome needs (`manifest.json`, `background.js`, `popup.*`,
`options.*`, `job.*`, `icons/`). In Chrome: `chrome://extensions` → enable **Developer mode** →
**Load unpacked** → pick `packages/extension/dist`. After a rebuild, hit the reload icon on the card.
Core is bundled from source (esbuild alias), so `packages/core/dist` is not needed.

| Browser | Build | Notes |
|---|---|---|
| Chrome | `npm run build -w @drime-notion/extension` → `dist/` | MV3 service worker |
| Edge | same `dist/` as Chrome | Edge runs Chrome MV3 extensions unchanged; load via `edge://extensions` |
| Firefox | `npm run build:firefox -w @drime-notion/extension` → `dist-firefox/` | MV3 with `background.scripts` (Firefox has no extension service workers), `browser_specific_settings.gecko` id, min Firefox 140 / Android 142. `npm run lint:firefox` runs `web-ext lint`: 0 errors, 0 warnings. Load via `about:debugging` → *Load Temporary Add-on*. Built and linted only — not exercised in a real Firefox. |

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

## Session mode (experimental, off by default, very likely unusable)

Settings → *Use my logged-in Drime session instead of a token*. The worker builds
`new DrimeClient({ auth: "session", fetch: sessionFetch, token: "" })` (no global `fetch` patch):
it fetches `https://app.drime.cloud/sanctum/csrf-cookie`, reads the `XSRF-TOKEN` cookie via
`chrome.cookies`, and sends it as `X-XSRF-TOKEN` with `credentials: "include"`,
`X-Requested-With: XMLHttpRequest` and **no** `Authorization` header (`src/drime-session.ts`).

What was verified, in a real Chromium extension service worker against the real Drime origin,
**without** a Drime login (`test/extension/session-mode.e2e.ts`):

- `/sanctum/csrf-cookie` → 204; the browser stores `XSRF-TOKEN` + the session cookie
  (`SameSite=None; Secure; domain=.drime.cloud`) and the worker can read the XSRF cookie.
- The session client's requests carry `Cookie`, `X-XSRF-TOKEN`, `X-Requested-With`, and no
  `Authorization` (captured at the network layer).
- Anonymous `GET /users/me` → 401, so Test connection correctly reports ✗.
- **Decisive negative signal:** a `POST /v1/notes` with a *bogus* `X-XSRF-TOKEN` gets **419 CSRF
  token mismatch** when the request comes from `Origin: https://app.drime.cloud` (Sanctum's stateful
  cookie path), but **403** from the extension — the same answer as a request with no Origin.
  Sanctum does not treat `chrome-extension://` as a stateful domain, so it ignores the cookie session
  for extension requests.

Not verified: a logged-in run (no password may be entered by automated tests, and no session
cookie was available without credentials). Given the 403-vs-419 evidence, session mode is
expected to fail even when logged in, unless Drime adds the extension origin to Sanctum's
stateful domains. It stays off by default and labelled experimental; use an API token.

## Notion OAuth (public integration) — optional

Implemented, verified against a fake OAuth server only; needs a registered Notion public
integration to use.

1. Create a **public** integration at notion.so/my-integrations. Add the redirect URI shown in
   Settings (`https://<extension-id>.chromiumapp.org/notion`).
2. Deploy the token-exchange endpoint in [`oauth-exchange/`](oauth-exchange/) (a ~60-line Cloudflare
   Worker: copy `wrangler.toml.example` → `wrangler.toml`, set `NOTION_OAUTH_CLIENT_ID` and
   `ALLOWED_ORIGINS=chrome-extension://<extension-id>`, `wrangler secret put
   NOTION_OAUTH_CLIENT_SECRET`, `wrangler deploy`). The client **secret never ships in the
   extension**; the worker holds it, checks the caller's origin and the redirect URI, calls
   `POST https://api.notion.com/v1/oauth/token`, and returns the token to the extension only.
3. Settings → *connect with Notion OAuth* → paste the client id and the worker's `/exchange` URL →
   **Connect with Notion**. The worker runs `chrome.identity.launchWebAuthFlow`, validates `state`,
   exchanges the code via your endpoint and saves the token like a pasted one.

CLI equivalent: `drime-notion notion-login [--port 8765] [--dotenv .env] [--no-open]` — runs a
localhost callback server, opens the authorize URL, exchanges the code with
`NOTION_OAUTH_CLIENT_ID` / `NOTION_OAUTH_CLIENT_SECRET` from the environment, and writes
`NOTION_TOKEN` into `.env` (never printed). Register `http://localhost:8765/callback`.

Offline tests (`test/extension/extension-logic.test.ts`) run both flows end-to-end against a fake
Notion OAuth server (authorize redirect + `/v1/oauth/token` enforcing Basic auth, single-use codes
and matching redirect URIs): the extension flow through the real exchange worker code, the CLI flow
in-process and as a real `notion-login` subprocess, plus denial, forged-state and wrong-secret cases.

## Permissions

| Permission | Why |
|---|---|
| `storage` | save tokens and settings locally |
| `activeTab` | read the current tab's URL to prefill the source when you open the popup |
| `cookies` | session mode only: read Drime's `XSRF-TOKEN` cookie |
| `identity` | optional Notion OAuth: `chrome.identity.launchWebAuthFlow` |
| `https://api.notion.com/*` | official Notion API (read pages/databases, write pages) |
| `https://www.notion.so/*`, `https://*.notion.site/*` | public page reader (`/api/v3/loadPageChunk`, `/api/v3/queryCollection`) |
| `https://app.drime.cloud/*` | Drime Pages API |

## Limitations

- Whole-tree mode is Notion → Drime only; Drime → Notion is single-page.
- Drime → Notion writes the page body; Notion databases inside a Drime page are not recreated.
- Notion's public reader is an unofficial endpoint and may change; pages must be shared to the web.
- Long trees are slow by design (≈250 ms politeness delay per call, plus Drime rate-limit backoff).
- Session mode is experimental and most likely cannot work from an extension (see above).

## Development

- `src/background.ts` — service worker: message router, single-page move, connection test,
  tree job over a Port running core's `migrateTree` (no local port of the migrator).
- `src/chrome-store.ts` — `chrome.storage.local` StateStore (key per workspace + root id) for resume.
- `src/notion-oauth.ts` — Notion OAuth URL building / callback validation / code exchange (pure).
- `src/parse.ts` — URL/id detection (pure; shared by popup, job page, worker).
- `src/drime-session.ts` — experimental session-mode `fetch` for `DrimeClient({ auth: "session" })`.
- `scripts/build.mjs` — Chrome (`dist/`) and Firefox (`dist-firefox/`) builds.

### Tests

```bash
npm run test:unit -w @drime-notion/extension        # offline: resume store, session request shape, OAuth (fake server)
npm run test:e2e  -w @drime-notion/extension        # real Chromium + the unpacked extension (headless; HEADED=1 to watch)
DN_ENV_FILE=/path/to/.env npm run test:e2e -w @drime-notion/extension   # + live Drime/Notion suite
```

`test/extension/*.e2e.ts` drive the real UI with Playwright. `ui.e2e.ts` and `session-mode.e2e.ts`
need no credentials (the dry run reads a public notion.site DB; session mode probes Drime
anonymously). `live.e2e.ts` needs `DRIME_API_TOKEN` (+ `NOTION_TOKEN` / `NOTION_TEST_PARENT` for
the Notion-API steps) and skips with a reason otherwise; it types tokens into Settings (never
logged), moves pages both ways, runs/cancels/resumes a whole-tree migration, verifies every result
through the APIs, and in `afterAll` trashes every Drime note / archives every Notion page it made and
checks that cleanup took. It also writes the 1280×800 store screenshots in `store-assets/` after
asserting no token fragment is rendered.
- `src/popup.*`, `src/options.*`, `src/job.*` — UI pages.
