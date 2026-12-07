# Privacy policy

*Drime ⇄ Notion browser extension. Last updated: 2026-12-07.*

## Summary

The extension does not collect, store, sell or transmit your data to the developer or to any third party. Everything it does happens between your browser, Notion and Drime.

## What the extension handles

| Data | Why | Where it goes | Where it is kept |
| --- | --- | --- | --- |
| Drime API token and workspace id (and, optionally, a Notion integration token) | To authenticate your requests to Drime and Notion | Only to `app.drime.cloud` and `api.notion.com` / `www.notion.so` / `*.notion.site`, from the extension's background worker | `chrome.storage.local` on your device. You can delete them from the extension's Settings page at any time |
| The content of pages you choose to move (text, images, database rows) | To copy it from Notion to Drime or the reverse | Directly between your browser and the Notion and Drime services you configured | Held in memory while the transfer runs; not saved by the extension |
| The URL of the active tab | To prefill the source field when you open the popup on a Notion or Drime page | Not transmitted | Not stored |

## What the extension does not do

- No analytics, telemetry, crash reporting or advertising.
- No servers operated by the developer; there is nowhere for your data to be sent.
- No remote code: all code ships inside the extension package.
- No reading or changing of pages you did not ask it to move, and no access to other sites.
- No selling or sharing of data, and no use of data for purposes unrelated to the single purpose of moving pages between Notion and Drime.

## Permissions

See [Permissions & single purpose](/store/permissions) for why each permission is needed.

## Third-party services

Content and tokens you configure are sent to Notion (Notion Labs, Inc.) and Drime under their own terms and privacy policies. The extension does not control how those services process data.

## Your control

Remove stored tokens in Settings, or uninstall the extension to delete all local data. Revoke the Notion integration or Drime token at the source to cut off access.

## Contact

Open an issue at https://github.com/vaddisrinivas/drime-notion/issues. For security issues use the private advisory form linked from the repository's Security tab.

## Changes

Material changes will be reflected here and in the extension's release notes.
