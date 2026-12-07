// Fidelity: the migration engine's relations pass, mention re-pointing and
// attachment re-hosting against the fake Drime (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DrimeClient, migrateTree, memoryStore, type IRPage, type IRBlock, type IRDatabase } from "../../packages/core/src/index.ts";
import { installFakeDrime } from "../support/fake-drime.ts";
import { fileHost, FAKE_PDF } from "../support/file-host.ts";

const client = () => new DrimeClient({ token: "t", retryBaseMs: 0 });
const source = (pages: Record<string, IRPage>) => ({
  async getPageById(id: string): Promise<IRPage> { const p = pages[id]; if (!p) throw new Error(`no page ${id}`); return structuredClone(p); },
});

const projects = (): IRDatabase => ({
  title: "Projects", sourceId: "db-projects",
  properties: [{ name: "Name", type: "text", isTitle: true }, { name: "Tasks", type: "relation", relationDbSourceId: "db-tasks" }],
  rows: [{ title: "Apollo", cells: { Tasks: "Design, Build" }, sourceId: "proj-1", relations: { Tasks: ["task-1", "task-2"] } }],
});
const tasks = (): IRDatabase => ({
  title: "Tasks", sourceId: "db-tasks",
  properties: [
    { name: "Name", type: "text", isTitle: true },
    { name: "Project", type: "relation", relationDbSourceId: "db-projects" },
    { name: "Blocks", type: "relation", relationDbSourceId: "db-tasks" },   // self relation
    { name: "Vendor", type: "relation", relationDbSourceId: "db-not-migrated" },
  ],
  rows: [
    { title: "Design", cells: { Project: "Apollo", Vendor: "Acme" }, sourceId: "task-1", relations: { Project: ["proj-1"], Blocks: ["task-2"], Vendor: ["v-1"] },
      body: [{ type: "paragraph", text: [{ text: "see " }, { text: "Spec", mention: { type: "page", id: "spec-page" }, href: "https://www.notion.so/specpage" }] }] },
    { title: "Build", cells: { Project: "Apollo" }, sourceId: "task-2", relations: { Project: ["proj-1"] } },
  ],
});

test("11/14/20: relations linked after all databases exist; mentions -> Drime pages; files re-hosted", async (t) => {
  const fake = installFakeDrime({ passthrough: fileHost({ "https://files.test/plan.pdf": { body: FAKE_PDF, type: "application/pdf" } }) });
  t.after(fake.restore);
  const mention = (id: string, label: string): IRBlock => ({ type: "paragraph", text: [{ text: "go to " }, { text: label, mention: { type: "page", id }, href: `https://www.notion.so/${id}` }] });
  const pages: Record<string, IRPage> = {
    root: { title: "Root", blocks: [
      mention("spec-page", "Spec"),
      mention("external-page", "Elsewhere"),
      { type: "file", fileKind: "pdf", url: "https://files.test/plan.pdf", name: "plan.pdf" },
      { type: "child_database", database: projects() },
      { type: "child_page", sourceId: "spec-page", text: [{ text: "Spec" }] },
      { type: "child_database", database: tasks() },
    ] },
    "spec-page": { title: "Spec", blocks: [mention("root", "Back to root")] },
  };
  const uploads: string[] = [];
  const res = await migrateTree(source(pages), client(), "root", { delayMs: 0, onUpload: (f) => uploads.push(f.name) });
  assert.deepEqual(res.failures, []);
  assert.equal(res.databases, 2);
  assert.equal(res.relationsLinked, 3, "Projects.Tasks, Tasks.Project, Tasks.Blocks (Vendor target not migrated)");

  const dbByTitle = (t: string) => [...fake.dbs.values()].find((d) => d.title === t)!;
  const P = dbByTitle("Projects"), T = dbByTitle("Tasks");
  const fld = (d: any, n: string) => d.fields.find((f: any) => f.name === n);
  assert.deepEqual([fld(P, "Tasks").type, fld(P, "Tasks").config], ["relation", { database_id: T.id }]);
  assert.deepEqual(P.rows[0].values[fld(P, "Tasks").id], [T.rows[0].id, T.rows[1].id]);
  assert.deepEqual(T.rows[0].values[fld(T, "Project").id], [P.rows[0].id]);
  assert.deepEqual(T.rows[0].values[fld(T, "Blocks").id], [T.rows[1].id], "self relation");
  assert.equal(fld(T, "Vendor").type, "text");
  assert.equal(T.rows[0].values[fld(T, "Vendor").id], "Acme", "unmigrated target keeps readable titles");

  const notes = [...fake.notes.values()];
  const root = notes.find((n) => n.title === "Root")!, spec = notes.find((n) => n.title === "Spec")!;
  const body = fake.content(root.id);
  const link = (b: any) => b.content.find((c: any) => c.type === "link");
  assert.equal(link(body[0]).href, `https://app.drime.cloud/dpages/${spec.id}`, "mention re-pointed at the migrated page");
  assert.equal(link(body[1]).href, "https://www.notion.so/external-page", "unmigrated mention keeps the source link");
  assert.equal(link(fake.content(spec.id)[0]).href, `https://app.drime.cloud/dpages/${root.id}`);
  const file = body.find((b: any) => b.type === "file");
  assert.match(file.props.url, /\/api\/v1\/file-entries\/\d+$/, "attachment copied into Drime");
  assert.equal(file.props.name, "plan.pdf");
  assert.deepEqual(uploads, ["plan.pdf"]);
  // mention inside a row body also re-pointed
  const rowBody = JSON.parse(T.rows[0].values.__row_note);
  assert.equal(link(rowBody[0]).href, `https://app.drime.cloud/dpages/${spec.id}`);

  // a re-run does not rebuild or relink anything
  const again = await migrateTree(source(pages), client(), "root", { delayMs: 0, store: memoryStore(res.idMap) });
  assert.equal(again.databases, 0);
  assert.equal(again.relationsLinked, 0);
});

test("relations pass can be turned off; dry run never links", async (t) => {
  const fake = installFakeDrime(); t.after(fake.restore);
  const pages: Record<string, IRPage> = { root: { title: "R", blocks: [{ type: "child_database", database: projects() }, { type: "child_database", database: tasks() }] } };
  const off = await migrateTree(source(pages), client(), "root", { delayMs: 0, relations: false });
  assert.equal(off.relationsLinked, 0);
  assert.ok([...fake.dbs.values()].every((d) => d.fields.every((f) => f.type !== "relation")));
  const dry = await migrateTree(source(pages), client(), "root", { delayMs: 0, dryRun: true });
  assert.equal(dry.relationsLinked, 0);
});
