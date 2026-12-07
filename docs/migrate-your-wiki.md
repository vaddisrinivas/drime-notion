# Migrating your wiki

A step-by-step guide for moving a Notion wiki (a page with sub-pages and databases) to Drime Pages.

<!-- Screenshots: replace the placeholders below with images from packages/extension/store-assets/ when available. -->

## 1. Decide public or private

| Your wiki is... | Use | Token |
| --- | --- | --- |
| Published to the web (`*.notion.site`) | `--url <published url>` | none |
| Private | `--from notion --page <id>` | `NOTION_TOKEN` |

For a private wiki, create an internal integration at notion.so/my-integrations, then share the **root** page with it. Sub-pages inherit access.

> **Screenshot placeholder:** Notion page menu > Connections > adding the integration.

## 2. Check your setup

```sh
drime-notion doctor
```

You want a check mark next to `drime token` (and `notion token` for private wikis). Use `--workspace <id>` or `DRIME_WORKSPACE_ID` to target a team workspace; `0` is personal.

## 3. Dry run

```sh
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --dry-run
```

The output lists every page, database and row count that would be created. Nothing is written.

> **Screenshot placeholder:** terminal showing the dry-run summary.

## 4. Run it

```sh
drime-notion migrate --url https://your.notion.site/Wiki-abc123
```

- Large wikis: raise `--concurrency` carefully; Notion throttles at about 3 requests per second and the client already retries 429/5xx.
- Interrupted? Run the same command again. The [ID map](/safety#the-id-map) resumes it.
- Pages whose body failed to write are listed at the end and the exit code is 1; re-run to retry only those.

Each page is verified after writing (read back and compared with what was sent) unless you pass `--no-verify`.

## 5. Review

Open the printed `root:` URL in Drime. Check:

- the sub-page tree and databases (see [Databases & row bodies](/databases))
- anything the [fidelity matrix](/fidelity) marks as approximated, e.g. link-preview cards for embeds and files

## 6. Keep it in sync

```sh
drime-notion migrate --url https://your.notion.site/Wiki-abc123 --incremental
```

`--incremental` re-syncs only pages changed since the last run. To automate it, use the [GitHub Action](/github-action) on a schedule.

## 7. Undo if needed

```sh
drime-notion rollback --manifest .drime-notion/manifests/<root>-ws0.json        # preview
drime-notion rollback --manifest .drime-notion/manifests/<root>-ws0.json --yes  # do it
```

Everything the migration created moves to the Drime **trash**, where it is recoverable. See [Safety](/safety).

## Using the extension instead

The [browser extension](/extension) runs the same engine with live progress and a Cancel button.

> **Screenshot placeholder:** extension popup > Whole tree > progress tab.
