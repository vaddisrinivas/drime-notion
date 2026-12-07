# FAQ and troubleshooting

Start with `drime-notion doctor`. It checks Node, `.env`, the Drime token and the Notion token without printing secrets.

## Notion errors

### "Could not find page ... Make sure the relevant pages and databases are shared with your integration"

The page is not shared with your integration. Notion's API only sees pages you explicitly connect.

1. Open the page in Notion, click **...** > **Connections** > add your integration.
2. Share the **root** page; sub-pages inherit.
3. Check `drime-notion doctor`: it prints how many pages are visible to the token. `0` means nothing is shared yet.

### 401 / "API token is invalid"

`NOTION_TOKEN` is wrong or from a different integration. Copy the **Internal Integration Secret** from notion.so/my-integrations. Re-run `drime-notion init` to replace it.

### 429 / rate limited

Notion allows about 3 requests per second. The client throttles and retries 429/5xx automatically; very large wikis are simply slow. Re-running resumes from the [ID map](/safety#the-id-map).

### The page works in the browser but `--url` fails

`--url` (public mode) needs the page to be **published to the web**. For a private page use `--from notion --page <id>` with a token.

## Drime errors

### "DrimeClient: token is required (DRIME_API_TOKEN)"

No Drime token in the environment or `.env`. Create one at app.drime.cloud > Settings > Developers, then `drime-notion init`.

### Pages land in the wrong place / "workspace mismatch"

Drime tokens and notes belong to a workspace. `0` is your personal workspace; team workspaces have their own numeric id. Make sure the id in `DRIME_WORKSPACE_ID` (or `--workspace`) matches the workspace where you want the pages, and that the token can write there. The ID map filename includes the workspace (`<root>-ws<id>.json`), so migrating the same root to a different workspace starts a separate map instead of confusing the two.

### A block was replaced by a notice

Drime's host runs a security filter that can reject a block's payload. The affected block is replaced with a notice linking to the original, and the rest of the page imports. The summary says how many blocks were isolated.

## Migration behaviour

### I ran it twice. Are there duplicates?

No. The ID map makes `migrate` idempotent. `--fresh` is the only thing that resets it; deleting the map file also means "start over".

### Some pages failed with "body not written"

The page was created but writing its body failed (often a transient network or rate-limit error). Run the same command again; only unfinished pages are retried.

### How do I undo a migration?

`drime-notion rollback --manifest <map> --yes` moves everything it created to the Drime trash. See [Safety](/safety).

### Images in my pages broke later

Notion's image URLs expire. drime-notion re-hosts body images on Drime during migration so they stay valid.

### Something is missing after migration

Check the [fidelity matrix](/fidelity) first: comments, version history, permissions and a few block types are not carried. Open an issue with the **Lossy block** template and (redacted) block JSON if something that should carry over did not.

## Other

### Does it send my data anywhere?

Only to the Notion and Drime APIs you point it at. Run history stays in `.drime-notion/runs.jsonl` locally (`drime-notion stats`; `--no-history` disables it). The extension keeps tokens in `chrome.storage.local` only. See the [privacy policy](/store/privacy-policy).

### Which Node version?

Node 22 or newer for npx/npm/Homebrew. The single-file binaries include their own runtime.
