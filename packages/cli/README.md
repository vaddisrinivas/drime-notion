# drime-notion

Migrate, back up and sync **Notion <-> Drime Pages** from the command line: page trees, databases and every row's page body.

```sh
npx drime-notion migrate --url https://your.notion.site/Page-abc123 --dry-run
npx drime-notion doctor
```

Needs Node >= 22. Configure with a `.env` (`drime-notion init`): `DRIME_API_TOKEN`, optional `DRIME_WORKSPACE_ID`, `NOTION_TOKEN` (private workspaces only).

Full docs, CLI reference, fidelity matrix and safety notes: https://github.com/vaddisrinivas/drime-notion

`drime-notion-server` (also installed) runs a Notion-API-compatible facade over Drime.
