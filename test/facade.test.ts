// In-process facade test: exercises the Notion-API surface against live Drime.
// Run: node test/facade.test.ts   (reads ../.env)
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { handle } from "../packages/cli/src/facade.ts";

async function loadEnv() {
  if (!existsSync(".env")) return;
  for (const line of (await readFile(".env", "utf8")).split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

async function main() {
  await loadEnv();
  const log = (l: string, r: any) => console.log(l, "->", r.status, JSON.stringify(r.json).slice(0, 140));

  // 1) users/me
  log("GET /v1/users/me", await handle("GET", "/v1/users/me", {}));

  // 2) create a page (as a Notion client would)
  const create = await handle("POST", "/v1/pages", {
    parent: { page_id: "root" },
    properties: { title: { title: [{ text: { content: "Via Notion SDK → Drime facade" } }] } },
    children: [
      { object: "block", type: "heading_1", heading_1: { rich_text: [{ plain_text: "Facade works" }] } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [
        { plain_text: "A Notion ", annotations: {} },
        { plain_text: "create-page", annotations: { code: true } },
        { plain_text: " call just created this in Drime.", annotations: {} },
      ] } },
      { object: "block", type: "to_do", to_do: { checked: true, rich_text: [{ plain_text: "Round-trip blocks" }] } },
    ],
  });
  log("POST /v1/pages", create);
  const id = create.json.id as string;

  // 3) read it back
  log("GET /v1/pages/:id", await handle("GET", `/v1/pages/${id}`, {}));

  // 4) read its blocks (Notion block list)
  const blocks = await handle("GET", `/v1/blocks/${id}/children`, {});
  console.log("GET /v1/blocks/:id/children ->", blocks.status, "blockTypes:",
    (blocks.json.results ?? []).map((b: any) => b.type));

  // 5) append a block
  log("PATCH /v1/blocks/:id/children", await handle("PATCH", `/v1/blocks/${id}/children`, {
    children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Appended via facade." }] } }],
  }));

  // 6) search
  const search = await handle("POST", "/v1/search", { query: "facade" });
  console.log("POST /v1/search ->", search.status, "found:", (search.json.results ?? []).length);

  console.log("\nDRIME_PAGE_URL:", `https://app.drime.cloud/dpages/${id}`);
}

main().catch((e) => { console.error("FAIL", e); process.exit(1); });
