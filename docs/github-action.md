# GitHub Action: back up Notion to Drime

A composite action that runs `drime-notion migrate --incremental --json` and uploads the ID map as an artifact. The ID map is also kept in the Actions cache between runs, so scheduled runs only sync what changed.

## Inputs

| Input | Required | Default | Description |
| --- | :---: | --- | --- |
| `notion-url` | one of | | Published Notion page URL (no Notion token needed) |
| `notion-page-id` | one of | | Notion page id (needs `notion-token`; share the page with the integration) |
| `drime-token` | yes | | Drime API token (use a secret) |
| `notion-token` | for private | | Notion integration token (use a secret) |
| `workspace` | no | `0` | Drime workspace id |
| `incremental` | no | `true` | Re-sync only changed pages |
| `depth` | no | unlimited | Max sub-page depth |
| `dry-run` | no | `false` | Plan only, write nothing |
| `version` | no | `latest` | `drime-notion` npm version to run |
| `artifact-name` | no | `drime-notion-id-map` | Name of the uploaded ID-map artifact |

Outputs: `result` (path to the JSON summary) and `manifest` (ID-map directory).

## Example: nightly backup

```yaml
name: Notion backup
on:
  schedule:
    - cron: "0 3 * * *"
  workflow_dispatch:

jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: vaddisrinivas/drime-notion@v0
        with:
          notion-page-id: ${{ vars.NOTION_ROOT_PAGE_ID }}
          notion-token: ${{ secrets.NOTION_TOKEN }}
          drime-token: ${{ secrets.DRIME_API_TOKEN }}
          workspace: ${{ vars.DRIME_WORKSPACE_ID }}
```

For a published wiki, use `notion-url: https://your.notion.site/Wiki-abc123` and drop `notion-token`.

::: tip First run
Start with `dry-run: "true"` (run it via `workflow_dispatch`), check the job summary, then switch it off.
:::

## Notes

- Tokens are passed to the CLI through environment variables, never on the command line.
- Pin `@v0` (or a commit SHA) once releases are tagged; pin `version:` to freeze the CLI.
- The job summary shows the migration result JSON. A non-zero exit (failed pages, verify mismatch) fails the job; re-running retries those pages.
