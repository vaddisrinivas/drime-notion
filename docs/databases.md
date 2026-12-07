# Databases & row bodies

In Notion, every database row is itself a page. drime-notion keeps that: a migrated database is a real Drime database, and each row that has page content keeps its **body** as the row's own note.

## What migrates

| Notion | Drime |
| --- | --- |
| Database (inline or full-page) | A Drime database with the same title, fields and a primary view |
| Property schema | Fields (see mapping below) |
| Row values | Row values |
| Row page body (blocks inside the row) | The row's note (`__row_note`), opened from the row |
| Views (table, gallery, board, list, calendar, timeline) | Every view, with filters, sorts, grouping, column order and hidden columns, when the source exposes them (the published-page scraper does; the official Notion API exposes no views, so only the primary view type is known there) |

## Property mapping

| Notion property | Drime field | Notes |
| --- | --- | --- |
| title | primary text | |
| rich_text | text | formatting flattened to plain text |
| number | number | |
| select | select | options and colors kept |
| status | select | Drime has no status type: options ordered group by group (To-do, In progress, Complete), colors kept |
| multi_select | multi-select | |
| date | date | start date; ranges keep the start |
| checkbox | checkbox | |
| url / email / phone_number | url / email / phone | |
| people / created_by / last_edited_by | person | Drime person tags (names); when the source exposes emails they are matched to Drime members for the Drime display name |
| files | files | expiring (Notion-hosted) files are re-hosted in Drime, any type up to 50 MB; stable external links are kept |
| relation | relation | a real Drime relation when the related database is migrated in the same run (linked in an end-of-run pass, self-relations included); otherwise the related titles as text |
| rollup, formula | number or text | the computed value at migration time (number when every value is numeric). Drime fields have no description, so there is no "computed" note |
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
