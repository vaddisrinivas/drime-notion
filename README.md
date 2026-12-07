# drime-notion

[![CI](https://github.com/vaddisrinivas/drime-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/vaddisrinivas/drime-notion/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Move Notion into [Drime](https://drime.cloud) Pages (and back).** Migrate a whole wiki - sub-pages, databases and every row's page body - back it up on a schedule, or move single pages in either direction. Dry-run first, resume on interruption, roll back if you change your mind.

[![drime-notion demo](demo/drime-notion-demo.gif)](demo/drime-notion-demo.mp4)

## Install

| | |
|---|---|
| **npx** (Node >= 22) | `npx drime-notion --help` |
| **npm** | `npm i -g drime-notion` |
| **Homebrew** | `brew install vaddisrinivas/tap/drime-notion` ([formula](homebrew/drime-notion.rb)) |
| **Single binary** | `drime-notion-<os>-<arch>` from the [GitHub Releases](https://github.com/vaddisrinivas/drime-notion/releases) page (macOS, Linux, Windows; no Node needed) |
| **Browser extension** | Chrome MV3, in [`packages/extension`](packages/extension) (load unpacked until it is on the Web Store) |
| **Claude / MCP** | [`@drime-notion/mcp`](packages/mcp) |
| **CI backup** | the [GitHub Action](docs/github-action.md) in this repo (`action.yml`) |

> npm, Homebrew, release binaries and the Web Store listing are prepared but **not published yet**. Until they are, run from a clone: `npm install && node packages/cli/src/cli.ts --help`.

## Quickstart

```sh
drime-notion init      # writes ./.env (DRIME_API_TOKEN, optional NOTION_TOKEN); then runs doctor
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --dry-run   # plan only, writes nothing
drime-notion migrate --url https://your.notion.site/Wiki-abc123             # do it (re-runs resume)
```

Private workspace: `drime-notion migrate --from notion --page <id>` with `NOTION_TOKEN` (share the page with your integration). Single pages: `export` / `apply` / `move` via the portable `.drime.json` hub. Everything else is in `drime-notion --help` (the [CLI reference](docs/cli.md) is generated from it).

## Features

▶ **[Watch the 2-minute tour](demo/drime-notion-demo.mp4)**: every feature below in one video.

### Migrate a whole workspace
```sh
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --dry-run   # plan: pages, databases, rows
drime-notion migrate --url https://your.notion.site/Wiki-abc123             # do it; Ctrl-C and re-run resumes
drime-notion migrate --from notion --page <id> --incremental               # private workspace, only what changed
drime-notion rollback --manifest .drime-notion/manifests/<root>-ws0.json --yes   # undo -> Drime trash
```
Whole page trees with nested sub-pages, databases with **every row's page body**, images re-hosted, and each page **verified** after writing. Blocks a host firewall rejects are isolated one by one, so the rest of the page still lands.

### Keep both sides in sync
```sh
drime-notion diff --from notion --page <id> --two-way                      # read-only: what changed where
drime-notion sync --from notion --page <id> --two-way --on-conflict skip   # push + pull, conflicts reported
drime-notion sync --from notion --page <id> --watch --interval 300         # a backup that keeps itself current
```
Changes are detected by content hash, not timestamps, so there are no false conflicts. Two-way sync is opt-in. `--on-conflict` accepts `skip` (the default), `notion-wins`, `drime-wins` or `newest-wins`. Deletes are only reported unless you pass `--propagate-deletes`.

### High-fidelity structure
| | |
|---|---|
| **Databases** | Columns, rows, row bodies, inline databases in both directions |
| **Relations** | Real Drime relation fields (including self-relations), linked after all databases exist |
| **Views** | Grid, board and gallery views, with filters, sorts, grouping and hidden columns; status groups |
| **Values** | Formula and rollup results, person fields (matched by email), files, PDFs, audio and video |
| **Text** | Page mentions point to the migrated page, synced blocks, bookmark captions, comments as callouts |

The full block-by-block list is in the [fidelity matrix](docs/fidelity.md).

### Import from anywhere, export to anything
```sh
drime-notion import-files --from obsidian   --path ~/Vault --as-database   # folders, [[wikilinks]], front-matter
drime-notion import-files --from confluence --path space-export.zip
drime-notion import-files --from gdoc       --path doc.zip
drime-notion import-files --from enex       --path notebook.enex --to notion
drime-notion export-files --to pdf      --page <drime id> --recursive
drime-notion export-files --to obsidian --page <drime id> --recursive --out ./vault
```
Imports: Markdown, Obsidian, Confluence (HTML or XML export), Google Docs (HTML export) and Evernote ENEX. Exports: Markdown, Obsidian, HTML and PDF (PDF uses your local Chromium). Every import into Drime prints a `rollback` command that undoes it.

### No terminal needed: the browser extension
<p><img src="packages/extension/store-assets/popup.png" width="49%"> <img src="packages/extension/store-assets/job.png" width="49%"></p>

Paste any Notion or Drime link to move a single page in either direction, or migrate a whole tree with live progress, Cancel and Resume. It works in Chrome and Edge, and there is a Firefox build (`npm run build:firefox -w @drime-notion/extension`).

### Automate it
- **Claude / MCP:** the [`@drime-notion/mcp`](docs/mcp.md) server lets Claude migrate, diff, back up and diagnose. Writes are dry-run by default.
- **GitHub Action:** a [nightly incremental Notion backup to Drime](docs/github-action.md), with the ID map kept between runs.
- **Notion-API-compatible facade:** point an existing Notion SDK at Drime ([below](#notion-api-compatible-facade)).

### Tested against the real thing
182 offline tests, 17 live tests against the real Notion and Drime APIs, and 12 end-to-end tests of the extension in real Chromium. The live tests tag everything they create and clean it up afterwards.

## Why you can trust a migration

- **Dry run** on every write command (`--dry-run`), and `--json` for scripting.
- **ID map:** progress is recorded per root, so re-runs resume and never duplicate; `--incremental` re-syncs only changed pages.
- **Verify:** each page is read back and compared with what was sent.
- **Rollback:** `rollback --manifest <map> --yes` moves everything a migration created to the Drime trash (recoverable).
- **Honest fidelity:** a [block-by-block matrix](docs/fidelity.md) and a per-transfer fidelity report show what carries over and what is approximated.
- **Local only:** tokens stay in your `.env` / browser storage; run history (`drime-notion stats`) never leaves your disk.

## How it works

One portable engine, several shells. Every format speaks a neutral intermediate representation (IR) and a portable hub file, `.drime.json`, so each new format is one adapter - N adapters, not N^2.

```
Notion ──┐                        ┌──▶ Drime
Markdown ─┼─▶  IR  ─▶ .drime.json ─┼──▶ Notion
Drime ───┘       (the hub)        └──▶ (file)
```

| Package | What it is |
|---|---|
| [`packages/core`](packages/core) | The engine: IR, mappers, the migration engine, ID map, `.drime.json`, and fetch-only clients. No `node:*` imports, so it runs in Node, browsers and extension workers. |
| [`packages/cli`](packages/cli) (`drime-notion`) | CLI over core, plus a Notion-API-compatible facade server (`drime-notion-server`). |
| [`packages/extension`](packages/extension) | Chrome MV3 extension: pages both ways, whole-tree Notion to Drime with live progress. |
| [`packages/mcp`](packages/mcp) (`@drime-notion/mcp`) | MCP server so Claude can migrate, backfill, export and diagnose. |

## Docs

[Getting started](docs/getting-started.md) - [Migrating your wiki](docs/migrate-your-wiki.md) - [Fidelity matrix](docs/fidelity.md) - [Databases & row bodies](docs/databases.md) - [Safety](docs/safety.md) - [FAQ](docs/faq.md) - [Extension](docs/extension.md) - [MCP](docs/mcp.md) - [GitHub Action](docs/github-action.md)

Build the site locally with `npm run docs:dev` / `npm run docs:build` (VitePress).

## Notion-API-compatible facade

`drime-notion-server` (from a clone: `npm run serve`) speaks a subset of Notion's REST API on `http://localhost:3400` and drives Drime, so an existing Notion SDK or integration can target Drime by changing its base URL.

## Develop

Node >= 22; the repo runs `.ts` directly (native type stripping), so there is no build step for core or the CLI during development.

```sh
npm install
npm run typecheck && npm test      # strict tsc + offline unit tests (no network, no tokens)
npm run test:live                  # real Drime/Notion; needs .env, cleans up after itself, skips without tokens
npm run build                      # publishable JS bundles + the extension
npm run pack:check                 # what `npm publish` would ship
npm run build:sea                  # single-file binary for this machine (needs a SEA-capable Node)
npm run docs:build                 # VitePress site
```

See [CONTRIBUTING](CONTRIBUTING.md), [SECURITY](SECURITY.md), [CHANGELOG](CHANGELOG.md). License: [MIT](LICENSE).
