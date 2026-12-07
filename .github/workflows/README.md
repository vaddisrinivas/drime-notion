# Workflows and the secrets they need

| Workflow | Trigger | Secrets (Settings > Secrets and variables > Actions) |
|---|---|---|
| `ci.yml` | push / PR | none |
| `codeql.yml` | push / PR / weekly | none |
| `docs.yml` | push to `main` (docs paths) | none; enable **Settings > Pages > Source: GitHub Actions** |
| `live.yml` | nightly + manual | `DRIME_API_TOKEN`, `DRIME_WORKSPACE_ID`, `NOTION_TOKEN`, `NOTION_TEST_PARENT` (all optional; the job succeeds with a notice when absent) |
| `release-please.yml` | push to `main` | none to open release PRs; `NPM_TOKEN` (npm automation token) to publish to npm when a release is cut; optional `RELEASE_PLEASE_TOKEN` (PAT) so the release PR itself triggers CI |
| `release.yml` | `v*` tag, or called by release-please | none (uses `GITHUB_TOKEN`); builds single-file binaries and attaches them to the GitHub Release |

## Live-test secrets

- `DRIME_API_TOKEN` - Drime API token (app.drime.cloud > Settings > Developers). Use a **test workspace**; live tests create pages (tagged `dn-live-...`) and move them to the trash afterwards.
- `DRIME_WORKSPACE_ID` - numeric workspace id (0 = personal).
- `NOTION_TOKEN` - Notion internal integration token.
- `NOTION_TEST_PARENT` - id of a sandbox Notion page shared with that integration. Notion writes happen only beneath it and are archived afterwards.

Without `NOTION_TOKEN` + `NOTION_TEST_PARENT` the Notion tests skip; without `DRIME_API_TOKEN` the whole job is skipped.
