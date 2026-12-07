# drime-notion

[![CI](https://github.com/vaddisrinivas/drime-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/vaddisrinivas/drime-notion/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Interoperability between [Drime](https://drime.cloud) Pages and Notion.**

One portable engine, two shells (CLI + Chrome extension). Everything
flows through a single neutral intermediate representation (IR) and a portable hub
file, `.drime.json`, so every format is one adapter away — N adapters, not N².

```
Notion ──┐                        ┌──▶ Drime
Markdown ─┼─▶  IR  ─▶ .drime.json ─┼──▶ Notion
Drime ───┘       (the hub)        └──▶ (file)
```

## Demo

[![drime-notion demo](demo/drime-notion-demo.gif)](demo/drime-notion-demo.mp4)

> **[▶ Watch with audio (54s)](demo/drime-notion-demo.mp4)** — the migration, the IR engine, and database rows that keep their page bodies. Made with [framecraft](https://github.com/vaddisrinivas/framecraft): one prompt, no screen recording.

## Monorepo layout

| Package | What it is |
|---|---|
| [`packages/core`](packages/core) | The engine: IR, block/database mappers, the `.drime.json` hub, and fetch-only network clients. **No `node:*` imports** — runs in Node, the browser, and an extension worker. |
| [`packages/cli`](packages/cli) | Node CLI over core: `export` / `apply` / `move` / `migrate`, plus a Notion-API-compatible facade server. |
| [`packages/extension`](packages/extension) | Chrome MV3 extension over core: page move both ways, whole-tree Notion → Drime with live progress, URL/active-tab detection. Background worker bypasses CORS (host_permissions) and Drime's Sanctum CSRF (chrome-extension origin). |

Zero runtime dependencies. Node ≥ 22, run `.ts` directly (native type-stripping).
Dev: `npm run typecheck` (strict `tsc`), `npm test` (offline unit tests), `npm run build` (extension).

## Install

```bash
npm install
```

(links the workspace packages; no external deps to download)

## CLI

```bash
node packages/cli/src/cli.ts init      # interactive .env setup + connection check
node packages/cli/src/cli.ts doctor    # node, tokens, connectivity (never prints secrets)
node packages/cli/src/cli.ts --help
```

| Command | Does |
|---|---|
| `export <source>` | source → `.drime.json` |
| `apply --file x.drime.json [--to drime\|notion]` | `.drime.json` → target |
| `move <source> --to <target>` | both steps at once |
| `migrate --url <published notion url>` | whole **public** Notion tree (sub-pages + databases) → Drime |
| `migrate --from notion --page <id>` | whole **private** workspace tree → Drime (needs `NOTION_TOKEN`) |
| `rollback --manifest <file> [--yes]` | undo a migrate: move every note it created to the Drime trash |
| `backfill --db <drime db> --url <notion db>` | add missing row page bodies to an **existing** Drime database (rows matched by title; `--force` overwrites) |
| `import --from <notion\|notion-json\|markdown\|drime> --to <drime\|notion>` | direct, no hub file |
| `list --from <notion\|drime>` | pages you can see |
| `doctor` / `init` | check / set up config |

`<source>` auto-detects: `--url <notion url>` or `--page <drime uuid>`.

**Safe by default**
- `--dry-run` (`-n`) on any write command: read everything, print the plan, write nothing.
- `migrate` is **idempotent**: progress is recorded in `.drime-notion/manifests/<root>.json`, so a
  re-run resumes and never duplicates (`--fresh` starts over, `--manifest` picks a file).
- `rollback` undoes a migrate (Drime trash, recoverable).
- `--json` for machine-readable output (progress goes to stderr).
- Notion calls are throttled (~3 req/s) and retried on 429/5xx; errors say how to fix them
  (e.g. "share the page with your integration").

### Examples

```bash
node packages/cli/src/cli.ts move --url https://foo.notion.site/Page-abc --to drime
node packages/cli/src/cli.ts move --page <DRIME_UUID> --to notion --parent <NOTION_PARENT_ID>
node packages/cli/src/cli.ts migrate --url https://foo.notion.site/Wiki-abc --dry-run
node packages/cli/src/cli.ts migrate --from notion --page <id>
node packages/cli/src/cli.ts backfill --db https://app.drime.cloud/dpages/db/<uuid> --url https://foo.notion.site/DB-abc -n
```

## Fidelity

Full-fidelity **both directions**: headings, lists, to-dos, toggles, callouts, code,
dividers, images, **columns, tables, equations, bookmarks**, icon/cover.
`migrate` also brings the **sub-page tree** and **databases** (Notion DB ⇄ real Drime DB /
real Notion DB), **including each row's own page body** (Drime row-note / Notion row page). Body images are re-hosted (expiring Notion S3 → permanent). Every
`apply`/`move` prints a per-transfer fidelity report (block histogram + any degradations).
Writes to Notion are depth- and size-safe: any nesting depth, >100 blocks, text >2000 chars,
unknown code languages normalized.

## Credentials

- **Drime** — `DRIME_API_TOKEN` in a local `.env` (Settings → Developers).
- **Notion** — a **private integration** token (notion.so/my-integrations); share the
  page with the integration, then set `NOTION_TOKEN`. Keep it out of the repo `.env`;
  load it from your secret store at process start, e.g.:

```bash
run-with-agent-env.sh node --env-file=.env packages/cli/src/cli.ts move --from notion --page <id> --to drime
```

## Notion-API-compatible facade

`packages/cli/src/server.ts` speaks a subset of Notion's REST API and drives Drime, so
an existing Notion SDK/integration can target Drime by base URL alone:

```bash
node packages/cli/src/server.ts    # http://localhost:3400
```

## Status

Verified live against production Drime: pages (all block types, both directions),
databases both directions with row bodies, `migrate` tree (idempotent re-run + rollback),
`backfill`, `.drime.json` round-trip, the facade. 71 offline unit tests in CI (Node 22/24).
Extension: built and smoke-tested headless; see its [README](packages/extension/README.md)
for what is verified in a real browser. Session mode is experimental.

See [CONTRIBUTING](CONTRIBUTING.md), [SECURITY](SECURITY.md), [CHANGELOG](CHANGELOG.md). License: [MIT](LICENSE).
