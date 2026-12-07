# Browser extension

A Manifest V3 extension over the same engine as the CLI. It moves single pages either direction and migrates whole Notion trees with live progress, without a terminal.

## Why an extension

- Notion's API sends no CORS headers, so a web page cannot call it. The extension's background worker has host permissions and can.
- Drime's rich-page writes use Laravel Sanctum, which forces CSRF handling for browser origins. From a `chrome-extension://` origin the Bearer token works as it does from Node.

## Features

- **Page mode:** Notion to Drime and Drime to Notion.
- **Whole-tree mode:** Notion to Drime, recursively: sub-pages, databases, and row bodies.
- **Paste a URL or id:** auto-detects Notion (`*.notion.site`, `notion.so`, 32-hex id) vs Drime (`app.drime.cloud/dpages/<uuid>`).
- **Active-tab prefill** when the popup opens on a Notion or Drime page.
- **Published pages without a token** via Notion's public page API.
- **Live progress, Cancel and Dry run** for tree migrations.
- **Test connection** in Settings.

## Install

Until it is listed on the Chrome Web Store, build and load it unpacked:

```sh
npm install
npm run build -w @drime-notion/extension
```

Then `chrome://extensions` > Developer mode > **Load unpacked** > `packages/extension/dist`.

## Settings

Open **Settings** from the popup. Enter your Drime API token and workspace id (and a Notion integration token for private workspaces). They are stored in `chrome.storage.local` on your machine only. See the [privacy policy](/store/privacy-policy) and [permissions](/store/permissions).

::: warning Session mode is experimental
"Use my Drime login" reuses your app.drime.cloud session cookie instead of an API token and needs the `cookies` permission. Prefer an API token.
:::

> **Screenshot placeholder:** popup and progress tab. Store screenshots live in `packages/extension/store-assets/`.
