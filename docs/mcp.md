# MCP server

`@drime-notion/mcp` exposes drime-notion to Claude Desktop, Claude Code and any other [Model Context Protocol](https://modelcontextprotocol.io) client over stdio. It has no dependencies of its own; each tool runs the `drime-notion` CLI with `--json`, so behaviour matches the CLI exactly.

## Tools

| Tool | What it does | Default |
| --- | --- | --- |
| `migrate` | Notion page tree to Drime (`url` for a published page or `pageId` for a private one; `depth`, `incremental`) | **`dryRun: true`** |
| `backfill` | Add missing row bodies to an existing Drime database | **`dryRun: true`** |
| `doctor` | Check Node, `.env`, Drime and Notion connectivity (no secrets printed) | |
| `export_page` | A Notion page (published URL) or Drime page (UUID) to a `.drime.json` envelope, returned as JSON | |
| `list_pages` | List pages in Notion (`source: notion`) or Drime | |

Tools that write are dry-run unless the model passes `dryRun: false`, so a first call can never change anything.

## Credentials

Set them in the server's environment, never as tool arguments:

`DRIME_API_TOKEN`, `DRIME_WORKSPACE_ID` (optional), `NOTION_TOKEN` (optional).

## Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "drime-notion": {
      "command": "npx",
      "args": ["-y", "@drime-notion/mcp"],
      "env": {
        "DRIME_API_TOKEN": "<your drime token>",
        "DRIME_WORKSPACE_ID": "0",
        "NOTION_TOKEN": "<optional notion integration token>"
      }
    }
  }
}
```

## Claude Code

```sh
claude mcp add drime-notion -e DRIME_API_TOKEN=<token> -e NOTION_TOKEN=<token> -- npx -y @drime-notion/mcp
```

## From a clone

```sh
npm install
node packages/mcp/src/server.ts          # speaks MCP on stdin/stdout
```

Point `DRIME_NOTION_CLI` at a specific CLI entry (`.../dist/cli.js`) to override discovery.

## Protocol

Newline-delimited JSON-RPC 2.0: `initialize`, `ping`, `tools/list`, `tools/call`. Protocol versions 2025-06-18, 2025-03-26 and 2024-11-05 are accepted. Tool failures return `isError: true` with the CLI's message.
