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

## Quickstart

```sh
drime-notion init      # writes ./.env (DRIME_API_TOKEN, optional NOTION_TOKEN); then runs doctor
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --dry-run   # plan only, writes nothing
drime-notion migrate --url https://your.notion.site/Wiki-abc123             # do it (re-runs resume)
```

Private workspace: `drime-notion migrate --from notion --page <id>` with `NOTION_TOKEN` (share the page with your integration). Single pages: `export` / `apply` / `move` via the portable `.drime.json` hub. Everything else is in `drime-notion --help` (the [CLI reference](docs/cli.md) is generated from it).

### Keep in sync, import, export

```sh
drime-notion diff  --from notion --page <id> [--two-way]                     # read-only: what changed where
drime-notion sync  --from notion --page <id> [--two-way] [--on-conflict skip|notion-wins|drime-wins|newest-wins]
drime-notion sync  --from notion --page <id> --watch --interval 300          # keep a backup current
drime-notion import-files --from markdown|obsidian|confluence|gdoc|enex --path <file|folder|zip> [--to drime|notion]
drime-notion export-files --to markdown|obsidian|html|pdf --page <drime id> [--recursive]
```

Two-way sync is opt-in; without `--two-way`, Drime-side edits are reported and never overwritten. Conflicts are skipped and reported by default.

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
