# Getting started

## Install

Pick one. All of them run the same CLI.

::: code-group

```sh [npx (no install)]
npx drime-notion --help
```

```sh [npm global]
npm install -g drime-notion
drime-notion --help
```

```sh [Homebrew]
# from the project's tap (see homebrew/drime-notion.rb in the repo)
brew install vaddisrinivas/tap/drime-notion
```

```sh [Single binary]
# download drime-notion-<os>-<arch> from the GitHub Release, then:
chmod +x drime-notion-macos-arm64
./drime-notion-macos-arm64 --help
```

:::

Requires Node 22 or newer for npx / npm / Homebrew. The single binaries bundle their own runtime.

::: tip Browser instead?
The [extension](/extension) does single pages and whole trees from inside Notion or Drime, no terminal needed.
:::

## Credentials

| What | Where to get it | Needed for |
| --- | --- | --- |
| `DRIME_API_TOKEN` | app.drime.cloud > Settings > Developers | everything that touches Drime |
| `NOTION_TOKEN` | notion.so/my-integrations (internal integration) | private Notion workspaces and `--to notion` |

Published (public) `*.notion.site` pages need **no** Notion token.

```sh
drime-notion init     # asks for the values, writes ./.env (mode 0600, git-ignored)
drime-notion doctor   # checks node, tokens and connectivity; never prints secrets
```

For a private workspace, create an integration, then in Notion open the page > **...** > **Connections** and add it. Notion only exposes pages explicitly shared with the integration (see [troubleshooting](/faq)).

## First migration

Always dry-run first. It reads everything and writes nothing.

```sh
# a published Notion page
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --dry-run

# a private page (needs NOTION_TOKEN and the page shared with your integration)
drime-notion migrate --from notion --page <notion-page-id> --dry-run
```

Happy with the plan? Run it again without `--dry-run`. Progress is saved in an [ID map](/safety#the-id-map), so an interrupted run resumes and a re-run never duplicates pages.

```sh
drime-notion migrate --url https://your.notion.site/Wiki-abc123
```

## Single pages

Everything flows through the portable `.drime.json` hub file:

```sh
drime-notion export --url https://your.notion.site/Page-abc123 -o page.drime.json
drime-notion apply  --file page.drime.json                      # -> Drime
drime-notion apply  --file page.drime.json --to notion --parent <notion-parent-id>
drime-notion move   --page <drime-page-uuid> --to notion --parent <notion-parent-id>
```

## Local run history

Every real run is appended to `.drime-notion/runs.jsonl` in the working directory. `drime-notion stats` summarises it (runs per command, pages and rows created, failures, verify mismatches). It is **local only**: nothing is ever uploaded. Pass `--no-history` to skip recording.

## Next

- [Migrating your wiki](/migrate-your-wiki) - the full walkthrough
- [CLI reference](/cli)
- [Fidelity matrix](/fidelity)
