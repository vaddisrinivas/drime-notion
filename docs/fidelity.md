# Fidelity matrix

What survives each conversion. Derived from the block mappers in `packages/core/src/mapping/` and the degradation rules in `packages/core/src/fidelity.ts`; every `apply` / `move` also prints a per-transfer report with a block histogram and any degradations.

Legend: **✓** carried over faithfully, **~** carried with a documented approximation, **✗** not carried.

::: info Work in progress
Relations, files, views, mentions and comments are being improved in the 0.3 line (see the [changelog](https://github.com/vaddisrinivas/drime-notion/blob/main/CHANGELOG.md)). Rows below marked with ‡ describe the current behaviour of the released mappers and may improve.
:::

## Blocks

| Block | Notion -> Drime | Drime -> Notion | Markdown -> Drime | Notes |
| --- | :---: | :---: | :---: | --- |
| Paragraph | ✓ | ✓ | ✓ | |
| Heading 1-3 | ✓ | ✓ | ✓ | Levels deeper than 3 clamp to 3. Toggleable headings: heading ✓, toggle behaviour ~ |
| Bulleted list | ✓ | ✓ | ✓ | Nesting kept (any depth on Notion writes) |
| Numbered list | ✓ | ✓ | ✓ | |
| To-do | ✓ | ✓ | ✓ | Checked state kept |
| Toggle | ✓ | ✓ | ✗ | Markdown has no toggle |
| Quote | ✓ | ✓ | ✓ | |
| Callout | ✓ | ✓ | ✗ | Emoji icon kept; custom-image icons ~ |
| Code | ✓ | ~ | ✓ | Language kept. To Notion the language is normalised (aliases such as `js`, `py`); unsupported languages become `plain text`. Text over 2000 chars is split into chunks and reassembled |
| Divider | ✓ | ✓ | ✓ | |
| Image | ~ | ~ | ✗ | Re-hosted to a permanent Drime URL (Notion's S3 links expire). Drime -> Notion only accepts http(s) URLs, otherwise a paragraph |
| Table (simple) | ✓ | ✓ | ✗ | Cell formatting kept; header row/column flags are not carried (~) |
| Columns | ✓ | ~ | ✗ | Notion needs at least 2 populated columns; fewer are flattened inline and the report says so |
| Equation (LaTeX) | ✓ | ✓ | ✗ | |
| Bookmark | ✓ | ✓ | ✗ | Drime fetches the preview itself. To Notion only http(s) |
| Embed / video / PDF / file / audio / link preview | ~ | ✗ | ✗ | Notion -> Drime: becomes a bookmark card to the URL (the file is not copied in the block mapper) ‡. Drime has no equivalent block to send back |
| Sub-page | ✓ | ~ | ✗ | `migrate` rebuilds the full tree as nested Drime notes with native sub-page blocks. A single-page `apply` to Notion leaves a placeholder paragraph; use `migrate` |
| Inline database | ✓ | ~ | ✗ | `migrate` creates a real database. Single-page `apply` to Notion does not recreate it (reported as a warning) |
| Synced block | ~ | n/a | n/a | Content is inlined as a copy; the sync link is not kept |
| Table of contents | ✗ | n/a | n/a | Dropped; Drime regenerates from headings |
| Unknown block with text | ~ | n/a | n/a | Kept as a paragraph rather than dropped |

## Inline formatting

| Style | Notion -> Drime | Drime -> Notion | Markdown -> Drime |
| --- | :---: | :---: | :---: |
| Bold, italic | ✓ | ✓ | ✓ |
| Underline, strikethrough | ✓ | ✓ | ✗ |
| Inline code | ✓ | ✓ | ✓ |
| Links | ✓ | ✓ (http, https, mailto) | ✓ |
| Text color | ~ | ~ | ✗ |
| Background color | ✗ | ✗ | ✗ |
| Mentions (page, user, date) ‡ | ~ | n/a | n/a |
| Rich text over 100 runs (Notion limit) | n/a | ~ | n/a |

Text color maps to a text color. Mentions degrade to their plain text.

## Page properties

| Property | Notion -> Drime | Drime -> Notion |
| --- | :---: | :---: |
| Title | ✓ | ✓ |
| Icon (emoji / image) | ✓ | ✓ |
| Cover | ✓ (re-hosted) | ✓ |

## Databases

| | Notion -> Drime | Drime -> Notion |
| --- | :---: | :---: |
| Schema and rows | ✓ | ✓ |
| Row page bodies | ✓ | ✓ |
| text, number, select, multi-select, date, checkbox, url, email, phone | ✓ | ✓ |
| status | ~ (becomes select) | n/a |
| people, relation, rollup, formula | ~ (stored as text) ‡ | ~ (text) |
| files | ✓ (re-hosted) | ~ |
| Views | ~ (primary view type: grid, gallery, board, list, calendar) ‡ | ~ |
| Filters, sorts, grouping | ✗ | ✗ |

See [Databases & row bodies](/databases).

## Not carried in any direction

Page comments and discussion threads, version history, page permissions and sharing, backlinks, and workspace-level settings. Verify with `--dry-run` and the fidelity report before relying on a migration to replace your Notion workspace.
