# Contributing

## Dev setup

Requires Node >= 22 (it runs `.ts` files directly via type stripping; no build step for core/CLI).

```sh
npm install
cp .env.example .env   # only needed for live CLI runs; never commit it
```

## Scripts

| Script | What it does |
| --- | --- |
| `npm test` | Offline unit tests (`node --test "test/unit/*.test.ts"`). No network, no tokens. |
| `npm run typecheck` | `tsc -p tsconfig.json` over all packages and tests (no emit). |
| `npm run build` | Bundles the Chrome extension into `packages/extension/dist/`. |
| `npm run cli -- --help` | Run the CLI. |
| `npm run test:facade` | LIVE facade test against Drime; needs `DRIME_API_TOKEN`. Not run in CI. |

CI (`.github/workflows/ci.yml`) runs typecheck, unit tests and the extension build on Node 22 and 24.

## Layout

- `packages/core` — portable engine: IR (`src/ir.ts`), mappers (`src/mapping/*`), adapters (`src/adapters/*`). No `node:*` imports, so it runs in Node, the browser and the extension service worker. Keep it that way.
- `packages/cli` — Node CLI shell.
- `packages/extension` — Chrome MV3 shell (esbuild).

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
