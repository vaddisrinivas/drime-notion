# Contributing

## Dev setup

Requires Node >= 22 (it runs `.ts` files directly via type stripping; no build step for core/CLI during development; published packages ship bundled JavaScript).

```sh
npm install
cp .env.example .env   # only needed for live CLI runs; never commit it
```

## Scripts

| Script | What it does |
| --- | --- |
| `npm test` | Offline unit tests (`node --test "test/unit/*.test.ts"`). No network, no tokens. |
| `npm run typecheck` | `tsc -p tsconfig.json` over all packages and tests (no emit). |
| `npm run test:live` | LIVE tests (`test/live/*.live.test.ts`) against real Drime/Notion. Needs `.env`; skips without tokens; every created resource is tagged with the `RUN` prefix and cleaned up. Runs nightly in CI (`live.yml`). |
| `npm run build` | `build:packages` (core/cli/mcp JS bundles) + the Chrome extension. |
| `npm run pack:check` | Builds, then verifies what `npm pack` would publish (JS only, bin shebangs). Never publishes. |
| `npm run build:sea` | Single-file binary for this machine via Node SEA (`scripts/build-sea.sh`; set `NODE_BIN` to a SEA-capable node). |
| `npm run docs:dev` / `docs:build` | VitePress site in `docs/`. `docs:cli` regenerates `docs/cli.md` from `--help`. |
| `npm run lint:workflows` | Parses every workflow/action YAML and runs `actionlint` if installed. |
| `npm run cli -- --help` | Run the CLI from source. |

CI (`.github/workflows/ci.yml`) runs typecheck, unit tests, build, pack check and workflow lint on Node 22 and 24, plus a docs build.

### Bundling note for CLI commands

`packages/cli/src/cli.ts` discovers plugin commands (`packages/cli/src/commands/*.ts`) with `readdirSync` at runtime, which cannot work in a bundle. `scripts/build-packages.mjs` rewrites that loader at build time to statically import every `commands/*.ts` (files starting with `_` and `*.test.ts` are skipped) and fixes the `version` lookup. Just drop a file exporting `command` or `commands` into `commands/`; no registration is needed.

## Commits and releases

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat(core): ...`, `fix(cli): ...`, `docs: ...`). release-please reads them to open a release PR that bumps the version and updates the changelog; merging it tags the release, which builds the binaries and (with an `NPM_TOKEN` secret) publishes to npm.

## Layout

- `packages/core` — portable engine: IR (`src/ir.ts`), mappers (`src/mapping/*`), adapters (`src/adapters/*`). No `node:*` imports, so it runs in Node, the browser and the extension service worker. Keep it that way.
- `packages/cli` — Node CLI shell.
- `packages/extension` — Chrome MV3 shell (esbuild).
- `packages/mcp` — MCP stdio server (wraps the CLI).
- `docs/` — VitePress site; `homebrew/`, `action.yml`, `scripts/` — distribution and tooling.

## Adding an adapter

Every system speaks the canonical IR, so a new source or target is one adapter, not N mappers.

1. Implement `SourceAdapter` and/or `TargetAdapter` from `packages/core/src/adapters/types.ts`
   (`getPage` / `getDatabase` return `IRPage` / `IRDatabase`; `writePage` / `writeDatabase` take them).
2. Put the pure format conversion in a mapper under `packages/core/src/mapping/` (`<format>-to-ir.ts`, `ir-to-<format>.ts`). Keep network code in the adapter and the mapper pure.
3. Use `fetch` only (no `node:*`) so the adapter works in every shell.
4. Export it from `packages/core/src/index.ts`.
5. Add offline tests in `test/unit/` with a fixture in `test/fixtures/`. Cover every `IRBlockType` you support, and a round trip (IR -> format -> IR) where the format is readable. Mock `globalThis.fetch` for client code; never hit a live API in unit tests. Document any lossy field in the test.
6. Run `npm run typecheck && npm test`.

## Pull requests

Keep changes focused, include tests, and never commit tokens, `.env` files or real page exports containing private data.
