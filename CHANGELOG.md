# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Database row bodies: Notion row pages migrate into Drime row notes (`__row_note`), plus a backfill path (`writeRowBody`) for databases migrated before bodies were carried.
- Demo video (`demo/`), rendered from HTML scenes.
- Offline unit tests (`test/unit/`), root `tsconfig.json` typecheck, and GitHub Actions CI (Node 22 and 24).
- `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, this changelog.
- CLI: `backfill`, `rollback`, `doctor`, `init`, `version`; global `--dry-run` and `--json`.
- `migrate` is idempotent by default (per-root manifest in `.drime-notion/manifests/`, `--fresh` to restart).
- Notion client: request throttling (~3 req/s), retry on 429/5xx, actionable error hints, `search`, `listPages`.
- Notion writer: depth-safe `appendTree` (any nesting, >100 blocks), 2000-char text splitting, code-language normalization, row bodies on `writeDatabase`.
- Core: `hydrateRowBodies`, `backfillRowBodies`, `notionIdFrom`, `drimeDbIdFrom`, `DrimeClient.deleteNote`, injectable `fetch` / session auth for `DrimeClient`.
- Extension 0.2.0: whole-tree migration with live progress + cancel + dry run, URL/active-tab detection, connection test, masked token settings, experimental Drime session mode, icons.

### Fixed
- Public Notion scrape: database rows keep their real titles and bodies attach to the row (no duplicate "Untitled page" notes).
- Official Notion read no longer pulls sub-page content into the parent page.
- `notion-to-ir` reads children nested under the block type (`toggle.children`).

## [0.1.0]

### Added
- Initial monorepo: `@drime-notion/core` (IR, mappers, Drime/Notion/public-Notion adapters, fidelity report), `@drime-notion/cli`, and the Chrome MV3 extension.
