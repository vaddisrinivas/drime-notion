# Safety: dry-run, ID map, rollback

drime-notion is built so a mistake is cheap to notice and cheap to undo.

## Dry run

`--dry-run` (`-n`) works on every write command. It reads the source, builds the plan and prints it; it writes nothing to Notion or Drime and does not create an ID map.

```sh
drime-notion migrate --url <notion url> --dry-run
drime-notion apply --file page.drime.json --dry-run     # also prints the fidelity report
drime-notion backfill --db <drime db> --url <notion db> -n
```

The [MCP server](/mcp) defaults its `migrate` and `backfill` tools to dry-run as well.

## The ID map

`migrate` records every source-to-target pair (Notion id to Drime id, plus a content signature) in an ID map at `.drime-notion/manifests/<root>-ws<workspace>.json`. That gives you:

- **Resume:** an interrupted run continues where it stopped.
- **No duplicates:** re-running never creates a second copy of a page already migrated.
- **Incremental sync:** with `--incremental`, unchanged pages are skipped and changed ones are updated in place.
- **Retry:** pages whose body failed to write are retried by simply running the command again (`retry-failed` is an alias).
- **Rollback:** the list of what to undo.

`--fresh` resets the map and starts over; `--manifest <file>` picks a different map. Keep the map: delete it and the next run treats everything as new.

## Verification

After writing, each page is read back and compared with what was sent. Mismatches are reported and set exit code 1. Use `--no-verify` to skip (faster, less safe).

## Rollback

```sh
drime-notion rollback --manifest .drime-notion/manifests/<root>-ws0.json          # preview only
drime-notion rollback --manifest .drime-notion/manifests/<root>-ws0.json --yes    # perform
```

Notes created by the migration move to the Drime **trash** (children first); trash is recoverable in Drime. Rollback never touches Notion. It clears the map only if every note moved.

## What the tool never does

- It never deletes anything in Notion. Notion-side writes (`--to notion`) create new pages under the parent you name.
- Tokens are read from the environment or `.env`; they are never printed, logged or sent anywhere except the Notion and Drime APIs.
- Run history (`.drime-notion/runs.jsonl`, `drime-notion stats`) stays on your disk. `--no-history` disables it.
- Anything Drime's host-level security filter rejects is replaced by a notice linking back to the original block, so one bad block never loses the page.
