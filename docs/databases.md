# Databases & row bodies

In Notion, every database row is itself a page. drime-notion keeps that: a migrated database is a real Drime database, and each row that has page content keeps its **body** as the row's own note.

## What migrates

| Notion | Drime |
| --- | --- |
| Database (inline or full-page) | A Drime database with the same title, fields and a primary view |
| Property schema | Fields (see mapping below) |
| Row values | Row values |
| Row page body (blocks inside the row) | The row's note (`__row_note`), opened from the row |
| View type (table, gallery, board, list, calendar) | Primary view of the matching type, when the source exposes it |

## Property mapping

| Notion property | Drime field | Notes |
| --- | --- | --- |
| title | primary text | |
| rich_text | text | formatting flattened to plain text |
| number | number | |
| select / status | select | options and colors kept |
| multi_select | multi-select | |
| date | date | start date; ranges keep the start |
| checkbox | checkbox | |
| url / email / phone_number | url / email / phone | |
| people | text | stored as readable text |
| files | files | each file is re-hosted in Drime (Notion's signed URLs expire) |
| relation, rollup | stored as text | values preserved as readable text, not live links |
| formula | text | the computed value at migration time |
| created_time / last_edited_time | date | |

## Row bodies and the public scraper

The public (no-token) scraper lists rows without their bodies. `migrate` fetches the bodies of rows flagged as having content, pausing between requests, and writes them into each row's note. Over the official API they come with the rows.

## Backfill: add missing bodies to an existing database

If a database was migrated before bodies were carried, fix it in place without re-migrating:

```sh
drime-notion backfill --db https://app.drime.cloud/dpages/db/<uuid> --url <published notion database> --dry-run
drime-notion backfill --db <drime db id> --from notion --database <notion database id>   # via NOTION_TOKEN
```

Rows are matched by normalised title. The plan marks each row `write`, `skip-has-body`, `skip-no-body`, `no-match` or `failed`. Rows that already have a body are skipped unless you pass `--force`. Rows with duplicate titles pair up in order.

## Inline databases

A `child_database` block migrates as a real database and is re-inserted as a native inline database block in the parent page.
