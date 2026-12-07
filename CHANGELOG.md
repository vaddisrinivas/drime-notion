# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

<!-- INTEGRATOR: items marked (other workstreams) are summarised at a high level from concurrent work; adjust to match what actually lands. -->

### Added
- Packaging: `drime-notion` (CLI) and `@drime-notion/core` now publish compiled JavaScript (`dist/`), not TypeScript sources. The CLI is a single zero-dependency bundle (`dist/cli.js`, `bin: drime-notion`; plugin commands are inlined at build time); core ships ESM plus `.d.ts`. `npm run build:packages`, `npm run pack:check`.
- Single-file binaries via Node SEA (`scripts/build-sea.sh`) and a tag-triggered release workflow for linux-x64, macos-arm64, macos-x64 and windows-x64.
- Homebrew formula (`homebrew/drime-notion.rb`).
- `@drime-notion/mcp`: MCP stdio server with `migrate` and `backfill` (dry-run by default), `doctor`, `export_page` and `list_pages`.
- Composite GitHub Action (`action.yml`): back up Notion to Drime incrementally, ID map kept in the Actions cache and uploaded as an artifact.
- Documentation site (VitePress, `docs/`): getting started, generated CLI reference, fidelity matrix, databases, safety, extension, MCP, Action, wiki-migration guide, FAQ. Deployed to GitHub Pages by `docs.yml`.
- Chrome Web Store listing copy, privacy policy and permission justifications (`docs/store/`).
- Offline facade test (`test/unit/facade-offline.test.ts`, against the fake Drime); the live facade test moved to `test/live/facade.live.test.ts` with cleanup.
- CI: nightly live tests that skip cleanly without secrets, CodeQL, Dependabot, release-please (conventional commits, versioning, changelog), issue forms (bug, feature, lossy block) and a PR template.
- `drime-notion stats`: local-only run history (`.drime-notion/runs.jsonl`); nothing is uploaded. `--no-history` disables recording.
- (other workstreams) Migration engine moved into core with a shared ID map; sync / diff / watch commands.
- (other workstreams) Fidelity work: relations, files, views, mentions and comments.
- (other workstreams) Import/export formats: Markdown, Obsidian, Confluence, Google Docs, ENEX (Evernote), HTML and PDF.
- (other workstreams) Extension: end-to-end tests, OAuth sign-in and a Firefox build.

### Changed
- Root workspace renamed `drime-notion-monorepo` (private); the CLI package is now named `drime-notion` (was `@drime-notion/cli`).
- `test:facade` now runs the live facade test (`test/live/facade.live.test.ts`).
- README rewritten: concise top section, install matrix, quickstart.

### Added (earlier, pre-0.3 work)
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
