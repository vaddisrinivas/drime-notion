# Fidelity matrix

What survives each conversion. Derived from the block mappers in `packages/core/src/mapping/` and the degradation rules in `packages/core/src/fidelity.ts`; every `apply` / `move` also prints a per-transfer report with a block histogram and any degradations.

Legend: **✓** carried over faithfully, **~** carried with a documented approximation, **✗** not carried.

::: info Work in progress
Relations, files, views, mentions and comments were reworked in the 0.3 line (see the [changelog](https://github.com/vaddisrinivas/drime-notion/blob/main/CHANGELOG.md)).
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
| Bookmark | ✓ | ✓ | ✗ | Drime fetches the preview itself. Formatted captions round-trip (kept in an extra card prop; if the card is edited in Drime, the plain title remains). To Notion only http(s) |
| PDF / file / video / audio | ✓ | ~ | ✗ | Uploaded files and direct file links become Drime file / video / audio blocks; the file is copied into Drime by `migrate` (50 MB cap; on failure the source link is kept). To Notion: an external file / pdf / video / audio block (the url must be reachable by Notion) |
| Embed / hosted video (YouTube...) / link preview | ~ | ~ | ✗ | A bookmark card to the URL |
| Sub-page | ✓ | ~ | ✗ | `migrate` rebuilds the full tree as nested Drime notes with native sub-page blocks. Reading Drime keeps the real sub-page title. A single-page `apply` to Notion leaves a placeholder paragraph; use `migrate` |
| Inline database | ✓ | ✓ | ✗ | `migrate` creates a real database. Drime -> Notion: inline databases are recreated as inline Notion databases at their position (rows, row bodies, relations between them); nested inside columns/toggles they are placed after the body |
| Synced block | ~ | n/a | n/a | The first occurrence keeps the content; later copies become a callout linking to it |
| Comments | ~ | n/a | n/a | Official API only, with the integration's read-comments capability: one callout per discussion (author + time), appended to the page. Without the capability they are skipped |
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
| Mentions (page, user, date) | ~ | ~ | n/a |
| Rich text over 100 runs (Notion limit) | n/a | ~ | n/a |

Text color maps to a text color. Page mentions become links to the migrated Drime page (or the source page when it was not migrated); date mentions become readable dates ("Mar 5, 2024"); user mentions become the person's name.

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
| status | ~ (select, options ordered by group) | n/a |
| people | ~ (Drime person tags) | ~ (text) |
| relation | ✓ (real relation when both databases migrate; else titles as text) | ✓ (same rule) |
| rollup, formula | ~ (computed value as number / text) | ~ (text) |
| files | ✓ (re-hosted) | ~ (external links) |
| Views | ~ (all views from the published-page scraper; primary view only over the official API, which exposes none) | ✗ |
| Filters, sorts, grouping, hidden columns | ~ (published-page scraper; relative-date and relation filters skipped) | ✗ |

See [Databases & row bodies](/databases).

## Not carried in any direction

Inline / block-level comment threads (only page-level comments are read), version history, page permissions and sharing, backlinks, and workspace-level settings. Verify with `--dry-run` and the fidelity report before relying on a migration to replace your Notion workspace.
