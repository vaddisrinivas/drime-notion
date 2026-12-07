// Live facade test: the Notion-API surface (packages/cli/src/facade.ts) against real Drime.
// Run: npm run test:live   (skips without DRIME_API_TOKEN; cleans up every page it creates)
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../../packages/cli/src/facade.ts";
import { RUN, skipDrime, trackDrimeNote, cleanup } from "./helpers.ts";

after(cleanup);

const rt = (t: string, a: Record<string, unknown> = {}) => ({ plain_text: t, annotations: a });
const text = (b: any) => (b[b.type].rich_text ?? []).map((r: any) => r.plain_text ?? r.text?.content ?? "").join("");

test("facade: users/me, create, read, blocks, append, search", { skip: skipDrime, timeout: 120_000 }, async () => {
  const me = await handle("GET", "/v1/users/me", {});
  assert.equal(me.status, 200);

  const title = `${RUN} facade`;
  const create = await handle("POST", "/v1/pages", {
    parent: { page_id: "root" },
    properties: { title: { title: [{ text: { content: title } }] } },
    children: [
      { object: "block", type: "heading_1", heading_1: { rich_text: [rt("Facade works")] } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [rt("A Notion "), rt("create-page", { code: true }), rt(" call.")] } },
      { object: "block", type: "to_do", to_do: { checked: true, rich_text: [rt("Round-trip blocks")] } },
    ],
  });
  assert.equal(create.status, 200);
  const id = trackDrimeNote(create.json.id as string);

  const page = await handle("GET", `/v1/pages/${id}`, {});
  assert.equal(page.status, 200);
  assert.equal(page.json.properties.title.title[0].plain_text, title);

  const blocks = await handle("GET", `/v1/blocks/${id}/children`, {});
  assert.deepEqual(blocks.json.results.map((b: any) => b.type), ["heading_1", "paragraph", "to_do"]);

  const patch = await handle("PATCH", `/v1/blocks/${id}/children`, {
    children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [rt("Appended via facade.")] } }],
  });
  assert.equal(patch.status, 200);
  const again = await handle("GET", `/v1/blocks/${id}/children`, {});
  assert.equal(again.json.results.length, 4);
  assert.equal(text(again.json.results[3]), "Appended via facade.");

  const search = await handle("POST", "/v1/search", { query: RUN });
  assert.ok(search.json.results.some((p: any) => p.id === id), "search finds the created page");
});
