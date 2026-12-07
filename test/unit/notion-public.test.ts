import { test } from "node:test";
import assert from "node:assert/strict";
import { NotionPublicSource } from "../../packages/core/src/index.ts";

// Constructor only: id parsing + origin detection. No network.
const HEX = "0123456789abcdef0123456789abcdef";
const DASHED = "01234567-89ab-cdef-0123-456789abcdef";

test("notion.site URL with slug-prefixed 32-hex id", () => {
  const s = new NotionPublicSource(`https://acme.notion.site/My-Page-${HEX}`);
  assert.equal(s.pageId, DASHED);
  assert.equal(s.origin, "https://acme.notion.site");
  assert.equal(s.name, "notion-public");
});

test("query string / hash after the id are ignored", () => {
  assert.equal(new NotionPublicSource(`https://acme.notion.site/Page-${HEX}?pvs=4`).pageId, DASHED);
  assert.equal(new NotionPublicSource(`https://acme.notion.site/${HEX}#block`).pageId, DASHED);
});

test("bare 32-hex id defaults to www.notion.so", () => {
  const s = new NotionPublicSource(HEX);
  assert.equal(s.pageId, DASHED);
  assert.equal(s.origin, "https://www.notion.so");
});

test("dashed uuid (bare and inside a URL)", () => {
  assert.equal(new NotionPublicSource(DASHED).pageId, DASHED);
  const s = new NotionPublicSource(`https://www.notion.so/${DASHED}`);
  assert.equal(s.pageId, DASHED);
  assert.equal(s.origin, "https://www.notion.so");
});

test("uppercase hex is accepted", () => {
  assert.equal(new NotionPublicSource(HEX.toUpperCase()).pageId, DASHED.toUpperCase());
});

test("explicit origin overrides URL origin and loses trailing slash", () => {
  const s = new NotionPublicSource(`https://acme.notion.site/${HEX}`, "https://custom.example.com/");
  assert.equal(s.origin, "https://custom.example.com");
  assert.equal(s.pageId, DASHED);
});

test("does not touch the network on construction", () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => { called = true; throw new Error("no network"); }) as typeof fetch;
  try { new NotionPublicSource(HEX); } finally { globalThis.fetch = original; }
  assert.equal(called, false);
});
