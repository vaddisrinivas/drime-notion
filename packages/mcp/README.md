# @drime-notion/mcp

MCP (stdio) server for [drime-notion](https://github.com/vaddisrinivas/drime-notion). Tools: `migrate`, `backfill` (both dry-run by default), `doctor`, `export_page`, `list_pages`. Each tool runs the `drime-notion` CLI with `--json`.

```json
{ "mcpServers": { "drime-notion": { "command": "npx", "args": ["-y", "@drime-notion/mcp"],
  "env": { "DRIME_API_TOKEN": "…", "NOTION_TOKEN": "…" } } } }
```

Full setup (Claude Desktop, Claude Code): see [docs/mcp.md](../../docs/mcp.md).
