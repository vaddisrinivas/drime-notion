/**
 * DocTree -> Drime / Notion. Two passes so cross links resolve:
 *   1. create every page (parent first) to learn its id / URL;
 *   2. resolve `doc:` links to those URLs, upload `asset:` files, write bodies
 *      (+ inline databases, + native sub-page blocks for children).
 * Every created page is recorded in an IdMap (rollback-compatible manifest).
 */
import {
  DOC_REF, ASSET_REF, walkDocs, cloneBlocks, mapBlockRefs, tagsBlock, blockToBlockNote, pagePlainText,
  buildDatabaseOnNote, irBlocksToNotion, appendTree, NotionTarget, isImageName, collectRefs,
  type DocTree, type DocNode, type DocAsset, type IRBlock, type IRDatabase, type IdMap, type DrimeClient, type NotionClient,
} from "../../../core/src/index.ts";

export type WriteEvent = { type: "page"; depth: number; title: string; url: string } | { type: "upload"; name: string; ok: boolean } | { type: "warn"; line: string };
export type TreeWriteResult = {
  root: { id: string; url: string; title: string };
  pages: { key: string; id: string; url: string; title: string }[];
  uploads: number;
  failedUploads: string[];
  databases: number;
  idMap: IdMap;
};
export type WriteOptions = {
  readAsset: (a: DocAsset) => Uint8Array | Promise<Uint8Array>;
  onEvent?: (e: WriteEvent) => void;
  /** Persist progress after every change (rollback manifest). */
  save?: (m: IdMap) => void | Promise<void>;
};

const now = () => new Date().toISOString();

/** Upload bytes to Drime storage; returns the Drime file URL (null on failure). */
export async function uploadToDrime(drime: DrimeClient, bytes: Uint8Array, name: string, mime: string): Promise<string | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const fd = new FormData();
    fd.append("file", new Blob([bytes as BlobPart], { type: mime || "application/octet-stream" }), name);
    if (drime.workspaceId) fd.append("workspaceId", String(drime.workspaceId));
    let res: Response;
    try {
      res = await fetch(`${drime.base}/uploads`, { method: "POST", headers: { Authorization: `Bearer ${drime.token}`, Accept: "application/json" }, body: fd });
    } catch { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
    if (res.status === 429 || res.status === 503) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
    if (!res.ok) return null;
    const j: any = await res.json().catch(() => ({}));
    const fe = j?.fileEntry ?? j?.data ?? j;
    return fe?.id ? `${drime.appOrigin}/api/v1/file-entries/${fe.id}` : null;
  }
  return null;
}

/** doc:key of a row folded into a database resolves to the database's host page. */
function hostKeys(tree: DocTree): Map<string, string> {
  const m = new Map<string, string>();
  walkDocs(tree.roots, (n) => {
    m.set(n.key, n.key);
    for (const r of n.database?.rows ?? []) if (r.sourceId) m.set(r.sourceId, n.key);
  });
  return m;
}

function nodeBlocks(n: DocNode): IRBlock[] {
  const blocks = cloneBlocks(n.page.blocks);
  if (n.tags?.length) blocks.unshift(tagsBlock(n.tags));
  return blocks;
}

export async function writeTreeToDrime(drime: DrimeClient, tree: DocTree, opts: WriteOptions, parentId?: string): Promise<TreeWriteResult> {
  const idMap: IdMap = {};
  const ids = new Map<string, string>();
  const pages: TreeWriteResult["pages"] = [];
  const save = async () => { await opts.save?.(idMap); };

  // pass 1: shells, parent first
  const order: { n: DocNode; depth: number; parent?: DocNode }[] = [];
  walkDocs(tree.roots, (n, depth, parent) => order.push({ n, depth, parent }));
  for (const { n, depth, parent } of order) {
    const title = n.page.title || "Untitled";
    const note = await drime.createNote(title, parent ? ids.get(parent.key) : parentId);
    ids.set(n.key, note.id);
    idMap[n.key] = { kind: "page", targetId: note.id, title, done: false, updatedAt: now(), ...(parent ? { parentSourceId: parent.key } : {}) };
    pages.push({ key: n.key, id: note.id, url: drime.pageUrl(note.id), title });
    opts.onEvent?.({ type: "page", depth, title, url: drime.pageUrl(note.id) });
    await save();
  }

  // assets: upload on first use
  const uploaded = new Map<string, string | null>();
  const failedUploads: string[] = [];
  const upload = async (key: string): Promise<string | null> => {
    if (uploaded.has(key)) return uploaded.get(key)!;
    const a = tree.assets[key];
    let url: string | null = null;
    if (a) {
      try { url = await uploadToDrime(drime, await opts.readAsset(a), a.name, a.mime ?? "application/octet-stream"); } catch { url = null; }
    }
    uploaded.set(key, url);
    if (!url) failedUploads.push(a?.name ?? key);
    opts.onEvent?.({ type: "upload", name: a?.name ?? key, ok: !!url });
    return url;
  };
  const hosts = hostKeys(tree);
  const resolveAll = async (blocks: IRBlock[]) => {
    const { hrefs, images } = collectRefs(blocks);
    const assetUrls = new Map<string, string | null>();
    for (const r of [...hrefs, ...images]) if (r.startsWith(ASSET_REF)) assetUrls.set(r, await upload(r.slice(ASSET_REF.length)));
    mapBlockRefs(blocks, {
      href: (h) => {
        if (h.startsWith(DOC_REF)) { const id = ids.get(hosts.get(h.slice(DOC_REF.length)) ?? ""); return id ? drime.pageUrl(id) : ""; }
        if (h.startsWith(ASSET_REF)) return assetUrls.get(h) ?? "";
        return undefined;
      },
      image: (u) => (u.startsWith(ASSET_REF) ? assetUrls.get(u) ?? "" : undefined),
    });
  };

  // pass 2: bodies
  let databases = 0;
  for (const { n } of order) {
    const id = ids.get(n.key)!;
    const blocks = nodeBlocks(n);
    await resolveAll(blocks);
    if (n.database) {
      const db: IRDatabase = cloneBlocks(n.database);
      for (const r of db.rows) if (r.body) await resolveAll(r.body);
      const made = await buildDatabaseOnNote(drime, id, db);
      blocks.push({ type: "child_database", targetDbId: made.dbId, targetViewId: made.viewId, database: db });
      idMap[`${n.key}#db`] = { kind: "database", targetId: made.dbId, title: db.title, done: true, viewId: made.viewId, updatedAt: now() };
      databases++;
    }
    for (const c of n.children) blocks.push({ type: "child_page", targetId: ids.get(c.key), text: [{ text: c.page.title }] });
    const content = blocks.map(blockToBlockNote);
    let icon = n.page.icon;
    if (icon?.startsWith(ASSET_REF)) icon = (await upload(icon.slice(ASSET_REF.length))) ?? undefined;
    await drime.writeContent(id, content, n.page.title || "Untitled", pagePlainText({ title: n.page.title, blocks }), { icon, cover: n.page.cover });
    idMap[n.key] = { ...idMap[n.key], done: true, blocksOut: content.length, updatedAt: now() };
    await save();
  }
  const r = pages[0];
  return { root: { id: r.id, url: r.url, title: r.title }, pages, uploads: [...uploaded.values()].filter(Boolean).length, failedUploads, databases, idMap };
}

/** Notion has no API for uploading local files we can rely on here: local
 *  images become a labelled paragraph; remote images are kept. */
export async function writeTreeToNotion(client: NotionClient, parentId: string, tree: DocTree, opts: WriteOptions): Promise<TreeWriteResult> {
  const ids = new Map<string, { id: string; url: string }>();
  const pages: TreeWriteResult["pages"] = [];
  const idMap: IdMap = {};
  const order: { n: DocNode; depth: number; parent?: DocNode }[] = [];
  walkDocs(tree.roots, (n, depth, parent) => order.push({ n, depth, parent }));
  for (const { n, depth, parent } of order) {
    const title = (n.page.title || "Untitled").slice(0, 2000);
    const body: Record<string, unknown> = {
      parent: { page_id: parent ? ids.get(parent.key)!.id : parentId },
      properties: { title: { title: [{ text: { content: title } }] } },
    };
    if (n.page.icon && !n.page.icon.startsWith(ASSET_REF)) body.icon = /^https?:\/\//i.test(n.page.icon) ? { external: { url: n.page.icon } } : { emoji: n.page.icon };
    if (n.page.cover) body.cover = { type: "external", external: { url: n.page.cover } };
    const j = await client.post(`/pages`, body);
    ids.set(n.key, { id: j.id, url: j.url });
    pages.push({ key: n.key, id: j.id, url: j.url, title });
    idMap[n.key] = { kind: "page", targetId: j.id, title, done: false, updatedAt: now() };
    opts.onEvent?.({ type: "page", depth, title, url: j.url });
    await opts.save?.(idMap);
  }
  const hosts = hostKeys(tree);
  const localImages = (bs: IRBlock[]) => {
    for (let k = 0; k < bs.length; k++) {
      const b = bs[k];
      if (b.type === "image" && b.url?.startsWith(ASSET_REF)) {
        const a = tree.assets[b.url.slice(ASSET_REF.length)];
        opts.onEvent?.({ type: "warn", line: `local image ${a?.name ?? b.url} not uploaded (Notion target keeps remote images only)` });
        bs[k] = { type: "paragraph", text: [{ text: `🖼 ${a?.name ?? "image"}${b.caption ? ` — ${b.caption}` : ""} (local image not uploaded)`, italic: true }] };
      }
      if (b.children) localImages(b.children);
    }
  };
  let databases = 0;
  for (const { n } of order) {
    const { id } = ids.get(n.key)!;
    const blocks = nodeBlocks(n);
    localImages(blocks);
    mapBlockRefs(blocks, {
      href: (h) => (h.startsWith(DOC_REF) ? ids.get(hosts.get(h.slice(DOC_REF.length)) ?? "")?.url ?? "" : h.startsWith(ASSET_REF) ? "" : undefined),
    });
    if (blocks.length) await appendTree(client, id, irBlocksToNotion(blocks));
    if (n.database) {
      const db = cloneBlocks(n.database);
      for (const r of db.rows) if (r.body) { localImages(r.body); mapBlockRefs(r.body, { href: (h) => (h.startsWith(DOC_REF) || h.startsWith(ASSET_REF) ? "" : undefined) }); }
      const made = await new NotionTarget(client, id).writeDatabase(db);
      idMap[`${n.key}#db`] = { kind: "database", targetId: made.id, title: db.title, done: true, updatedAt: now() };
      databases++;
    }
    idMap[n.key] = { ...idMap[n.key], done: true, updatedAt: now() };
    await opts.save?.(idMap);
  }
  const r = pages[0];
  return { root: { id: r.id, url: r.url, title: r.title }, pages, uploads: 0, failedUploads: [], databases, idMap };
}

/** What an import would do (dry run). */
export function planTree(tree: DocTree): { pages: number; databases: number; assets: number; lines: string[]; unresolvedLinks: number } {
  const lines: string[] = [];
  let pages = 0, databases = 0;
  walkDocs(tree.roots, (n, d) => {
    pages++;
    const count = (bs: IRBlock[]): number => bs.reduce((a, b) => a + 1 + count(b.children ?? []), 0);
    const { images } = collectRefs(n.page.blocks);
    const extra = [`${count(n.page.blocks)} blocks`, images.length ? `${images.length} image(s)` : "", n.tags?.length ? `tags: ${n.tags.join(", ")}` : "", n.database ? `database: ${n.database.rows.length} rows × ${n.database.properties.length} columns` : ""].filter(Boolean).join(", ");
    if (n.database) databases++;
    lines.push(`${"  ".repeat(d)}• ${n.page.title}  (${extra})`);
  });
  return { pages, databases, assets: Object.keys(tree.assets).length, lines, unresolvedLinks: tree.warnings.filter((w) => /unresolved/.test(w)).length };
}

export { isImageName };
