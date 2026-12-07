# drime-notion

**Interoperability between [Drime](https://drime.cloud) Pages and Notion.**

One portable engine, two shells (CLI today, Chrome extension scaffolded). Everything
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
| [`packages/extension`](packages/extension) | Chrome MV3 extension over core (scaffold). Background worker bypasses CORS (host_permissions) and Drime's Sanctum CSRF (chrome-extension origin). |

Zero runtime dependencies. Node ≥ 22, run `.ts` directly (native type-stripping).

## Install

```bash
npm install
```

(links the workspace packages; no external deps to download)

## CLI

Config via `.env` (Drime) + [agent-env](#credentials) (Notion). Then:

```bash
node packages/cli/src/cli.ts --help
```

| Command | Does |
|---|---|
| `export <source>` | source → `.drime.json` |
| `apply --file x.drime.json [--to drime\|notion]` | `.drime.json` → target |
| `move <source> --to <target>` | both steps at once |
| `migrate --url <published notion url>` | whole **public** Notion tree (sub-pages + databases) → Drime |
| `migrate --from notion --page <id>` | whole **private** workspace tree → Drime (needs `NOTION_TOKEN`) |
| `import --from <notion\|notion-json\|markdown\|drime> --to <drime\|notion>` | direct, no hub file |

`<source>` auto-detects: `--url <notion url>` or `--page <drime uuid>`.
Add `--manifest <file.json>` to any `migrate` to resume after a crash / skip done pages.

### Examples

```bash
node packages/cli/src/cli.ts move --url https://foo.notion.site/Page-abc --to drime
node packages/cli/src/cli.ts move --page <DRIME_UUID> --to notion --parent <NOTION_PARENT_ID>
node packages/cli/src/cli.ts migrate --from notion --page <id> --manifest run.json
```

## Fidelity

Full-fidelity **both directions**: headings, lists, to-dos, toggles, callouts, code,
dividers, images, **columns, tables, equations, bookmarks**, icon/cover.
`migrate` also brings the **sub-page tree** and **databases** (Notion DB ⇄ real Drime DB /
real Notion DB). Body images are re-hosted (expiring Notion S3 → permanent). Every
`apply`/`move` prints a per-transfer fidelity report (block histogram + any degradations).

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
databases both directions, `migrate` tree, `.drime.json` round-trip, the facade.
Extension is a working scaffold (single-page move both directions); options/OAuth,
Drime session mode, and extension-side tree migrate are TODO.

License: MIT.
