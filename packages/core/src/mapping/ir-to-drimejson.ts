import type { IRPage } from "../ir.ts";
import { pageToBlockNote } from "./ir-to-blocknote.ts";

/**
 * IR -> Drime "JSON (Portable)" envelope.
 *
 * This is the exact shape Drime Pages produces from its own
 * ⋯ → Export → "JSON (Portable)" menu (reverse-engineered from a live export):
 *
 *   { version: 1,
 *     note:    { id?, title, icon?, cover? },
 *     content: [ ...BlockNote blocks... ] }
 *
 * `content` is identical to what `pageToBlockNote` already emits (it is the same
 * BlockNote document Drime stores in a note's `content`). So this serializer is a
 * thin wrapper that adds the note envelope + Drime's icon/cover object shapes.
 *
 * Why emit this at all when Drime has no importer for it *today*:
 *  - it is a lossless, portable artifact of a single page (full block fidelity +
 *    icon/cover), independent of the unofficial write API;
 *  - the `version: 1` field signals Drime intends a matching import; if/when that
 *    ships, these files import natively with zero rework;
 *  - it is the natural payload for a browser extension that reconstructs pages in
 *    the user's own logged-in session.
 *
 * NOTE on images: icon/cover/body-image URLs here are left as the source's own
 * URLs (e.g. Notion's signed-S3 URLs, which expire). Re-hosting to permanent
 * Drime URLs requires an authenticated upload, so it happens at *apply* time (the
 * CLI's API path or the extension), not in this offline file.
 */

export type DrimeIcon = { emoji: string } | { url: string };
export type DrimeCover = { url: string } | { gradient: string };

export type DrimeNoteMeta = {
  id?: string;
  title: string;
  icon?: DrimeIcon;
  cover?: DrimeCover;
};

export type DrimePortable = {
  version: 1;
  note: DrimeNoteMeta;
  content: unknown[];
};

const isUrl = (s: string) => /^(https?:|data:)/i.test(s);

export function drimeIcon(icon: string | undefined): DrimeIcon | undefined {
  if (!icon) return undefined;
  return isUrl(icon) ? { url: icon } : { emoji: icon };
}

export function drimeCover(cover: string | undefined): DrimeCover | undefined {
  if (!cover) return undefined;
  // IR covers from Notion are always image URLs; Drime's gradient covers only
  // originate from a Drime source, which carries them as a url here anyway.
  return { url: cover };
}

/** Serialize one IR page into Drime's Portable-JSON envelope. */
export function pageToDrimeJson(page: IRPage): DrimePortable {
  const note: DrimeNoteMeta = { title: page.title || "Untitled" };
  const icon = drimeIcon(page.icon);
  if (icon) note.icon = icon;
  const cover = drimeCover(page.cover);
  if (cover) note.cover = cover;
  return { version: 1, note, content: pageToBlockNote(page) };
}
