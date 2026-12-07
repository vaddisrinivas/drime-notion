// Depth-safe Notion writer: NotionTarget.writePage must never send a payload
// nested more than 2 levels (Notion's API limit) or more than 100 children per
// request, yet the resulting tree must contain every block. Uses an in-memory
// fake of the Notion blocks API that enforces those limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NotionClient, NotionTarget, richOf, type IRBlock } from "../../packages/core/src/index.ts";

type Node = { id: string; type: string; text: string; children: Node[] };

function fakeNotion() {
  let seq = 0;
  const nodes = new Map<string, Node>();
  const root: Node = { id: "root", type: "page", text: "", children: [] };
  nodes.set("root", root);
  const violations: string[] = [];

  const depth = (b: any): number => {
    const kids = b[b.type]?.children ?? [];
    return kids.length ? 1 + Math.max(...kids.map(depth)) : 0;
  };
  const textOf = (b: any) => (b[b.type]?.rich_text ?? []).map((r: any) => r.text.content).join("");
  const make = (b: any): Node => {
    const n: Node = { id: `b${++seq}`, type: b.type, text: textOf(b), children: [] };
    nodes.set(n.id, n);
    for (const k of b[b.type]?.children ?? []) n.children.push(make(k));
    return n;
  };

  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "POST" && url.pathname === "/v1/pages") {
      const page: Node = { id: `p${++seq}`, type: "page", text: "", children: [] };
      nodes.set(page.id, page);
      root.children.push(page);
      return ok({ id: page.id, url: `https://notion.so/${page.id}` });
    }
    const m = /^\/v1\/blocks\/([^/]+)\/children$/.exec(url.pathname);
    if (m && method === "PATCH") {
      const parent = nodes.get(m[1]);
      if (!parent) return new Response(JSON.stringify({ code: "object_not_found" }), { status: 404 });
      if (body.children.length > 100) violations.push(`>100 children (${body.children.length})`);
      for (const b of body.children) if (depth(b) > 2) violations.push(`depth ${depth(b)} for ${b.type}`);
      const made = body.children.map(make);
      parent.children.push(...made);
      return ok({ results: made.map((n: Node) => ({ id: n.id, type: n.type })) });
    }
    if (m && method === "GET") {
      const parent = nodes.get(m[1])!;
      return ok({ results: parent.children.map((n) => ({ id: n.id, type: n.type, has_children: n.children.length > 0 })), has_more: false });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { root, violations, restore: () => { globalThis.fetch = orig; } };
}

const p = (t: string, children?: IRBlock[]): IRBlock => ({ type: "bulleted_list_item", text: [{ text: t }], ...(children ? { children } : {}) });
const count = (n: Node): number => n.children.reduce((a, c) => a + 1 + count(c), 0);
const flat = (n: Node): string[] => n.children.flatMap((c) => [c.text, ...flat(c)]).filter(Boolean);

test("writePage: 5-level nesting, column content, 150 blocks — no API limit violated, nothing lost", async () => {
  const fake = fakeNotion();
  try {
    const client = new NotionClient({ token: "t" });
    client.minIntervalMs = 0;
    const deep = p("L1", [p("L2", [p("L3", [p("L4", [p("L5")])])])]);
    const columns: IRBlock = {
      type: "column_list",
      children: [
        { type: "column", children: [p("colA", [p("colA-child", [p("colA-grandchild")])])] },
        { type: "column", children: [{ type: "paragraph", text: [{ text: "colB" }] }] },
      ],
    };
    const many = Array.from({ length: 150 }, (_, i) => ({ type: "paragraph", text: [{ text: `para ${i}` }] }) as IRBlock);
    const table: IRBlock = { type: "table", tableRows: [[[{ text: "a" }], [{ text: "b" }]], [[{ text: "c" }], [{ text: "d" }]]] };
    await new NotionTarget(client, "root").writePage({ title: "T", blocks: [deep, columns, table, ...many] });

    assert.deepEqual(fake.violations, []);
    const page = fake.root.children[0];
    const texts = flat(page);
    for (const t of ["L1", "L2", "L3", "L4", "L5", "colA", "colA-child", "colA-grandchild", "colB", "para 0", "para 149"]) {
      assert.ok(texts.includes(t), `missing ${t}`);
    }
    // deep chain kept its shape
    const l1 = page.children.find((c) => c.text === "L1")!;
    assert.equal(l1.children[0].children[0].children[0].children[0].text, "L5");
    // 5 (chain) + 1 column_list + 2 columns + 3 (colA chain) + 1 (colB) + 1 table + 2 rows + 150 paras
    assert.equal(count(page), 5 + 1 + 2 + 3 + 1 + 1 + 2 + 150);
  } finally {
    fake.restore();
  }
});

test("richOf splits text over 2000 chars and caps rich_text at 100 items", () => {
  assert.deepEqual(richOf([{ text: "x".repeat(4100) }]).map((r) => r.text.content.length), [2000, 2000, 100]);
  const many = richOf(Array.from({ length: 250 }, (_, i) => ({ text: `w${i} `, bold: i % 2 === 0 })));
  assert.ok(many.length <= 100);
  const joined = many.map((r) => r.text.content).join("");
  assert.ok(joined.startsWith("w0 ") && joined.endsWith("w249 "), "no text lost");
});
