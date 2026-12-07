# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0](https://github.com/vaddisrinivas/drime-notion/compare/v0.1.0...v0.2.0) (2026-12-07)


### Features

* **core:** add updateRow + writeRowBody for row-body backfill ([ec29280](https://github.com/vaddisrinivas/drime-notion/commit/ec292800a3f1f1b556d3a266ad1c2eefd82e4a52))
* **core:** fidelity 0.3 — relations, views, files, mentions, comments, synced blocks ([869f64b](https://github.com/vaddisrinivas/drime-notion/commit/869f64be04851a9eb91b1d8afc6596682b512b75))
* **core:** migration engine in core, shared ID map, live test harness ([46872b1](https://github.com/vaddisrinivas/drime-notion/commit/46872b1b600dd735f47ecad5fea02acc9ade83c0))
* **core:** row-body backfill (updateRow + writeRowBody) ([b94d0b9](https://github.com/vaddisrinivas/drime-notion/commit/b94d0b9ef45cf2ac9183c7c08364895c362ccba5))
* distribution + docs: SEA binaries, release/CI workflows, Action, Homebrew, VitePress docs, store assets ([d607672](https://github.com/vaddisrinivas/drime-notion/commit/d607672b6916fdfd14df37759651f866a4f3770c))
* **extension:** core migrateTree + resume, real-browser e2e, Firefox build, Notion OAuth ([3a23b28](https://github.com/vaddisrinivas/drime-notion/commit/3a23b28299c68154c7b9a22ee746412082bf728e))
* file formats — Markdown/Obsidian, Confluence, Google Docs, ENEX importers; Markdown/HTML/PDF exporters ([75117ef](https://github.com/vaddisrinivas/drime-notion/commit/75117ef8de25b644434e2093113c9c28c802f903))
* production-ready CLI, extension tree migrate, tests + CI ([b8c70c1](https://github.com/vaddisrinivas/drime-notion/commit/b8c70c13344348ea34e136820ae2b0e477acf5d2))
* **sync:** incremental + two-way sync, conflicts, deletes, watch, diff ([6aae646](https://github.com/vaddisrinivas/drime-notion/commit/6aae6461af0d5d4d5283897e75c67bfdfa831771))


### Bug Fixes

* **core:** blockNotePlain no longer crashes on table blocks ([a5d62ed](https://github.com/vaddisrinivas/drime-notion/commit/a5d62edb676db9e3f81fcd564bc201a5f7fcf437))
* **core:** cancel while loading row bodies no longer drops the database on resume ([6562fd2](https://github.com/vaddisrinivas/drime-notion/commit/6562fd2b431b41b5fb75a82dd920d9cd6bb44d28))
* doctor proves Drime auth via /users/me; run extension unit tests in npm test ([e75284b](https://github.com/vaddisrinivas/drime-notion/commit/e75284bd0e963be73a7f64ab70e9decbcc1694c7))
* **test:** resolve @drime-notion/core to source in tests (CI has no dist/) ([ca3aeba](https://github.com/vaddisrinivas/drime-notion/commit/ca3aebac8ffa78036e1d03f02c0281705c8e8c66))
* typecheck from clean checkout, hermetic MCP test, mcp README ([70d1ad7](https://github.com/vaddisrinivas/drime-notion/commit/70d1ad751b53f379681b3698a1ae85ead497f93e))

## [Unreleased]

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
- Migration engine in core (`migrateTree`) shared by CLI and extension: shared ID map, ordered concurrency, cancel/resume, dry run, `--incremental`, post-write verify, WAF block isolation.
- `sync` (incremental; opt-in `--two-way` with content-hash change detection and `--on-conflict` policies; `--propagate-deletes`; `--watch`) and read-only `diff`. MCP gained a `diff` tool.
- Fidelity: relations (Drime relation fields, self-relations), formula/rollup values, person fields, page mentions, comments as callouts, synced blocks, grid/board/gallery views with filters/sorts/grouping, status groups, file/PDF/audio/video attachments, bookmark captions, sub-page titles, inline databases in both directions, `DrimeSource.getDatabase`.
- `import-files` (Markdown, Obsidian vaults incl. `--as-database`, Confluence HTML/XML export, Google Docs HTML, Evernote ENEX) and `export-files` (Markdown, Obsidian, HTML, PDF via local Chromium). Drime imports are undoable with `rollback`.
- Extension: uses the core engine with resume (chrome.storage), Playwright e2e in real Chromium against live services, Notion OAuth (`chrome.identity` + exchange worker template; CLI `notion-login`), Firefox build (`build:firefox`, `web-ext lint` clean), real store screenshots.
- `DrimeClient.me()`; `doctor` now proves Drime auth (a bogus token used to show ok).

### Fixed
- Cancelling while database row bodies loaded could mark the page done without its database, so resume skipped it.
- `blockNotePlain` crashed on table blocks.
- Extension "Test connection" showed success for an invalid Drime token; popup now accepts `app.notion.com/p/…` URLs.

### Known limitations
- Extension "use my Drime login" session mode is experimental and currently rejected by Drime (off by default).
- Firefox build is linted, not run in a real Firefox. Notion OAuth needs a registered public integration. `.docx` import not implemented.
- Two-way sync excludes database rows/schemas; pages created in Drime are not pulled into Notion.

### Changed
- Notion sources no longer set page `editedAt` (Notion's `last_edited_time` has minute granularity); sync derives changes from content hashes.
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
