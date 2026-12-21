// The files map's tree, kept warm (server/git/tree.mjs builds it, server/git/docs.mjs adds the docs layer). One store per repository.
//   - The last built tree is kept in memory AND in a file next to the config (never in the project folder), with the signature of the repo it
//     was built from (refs + index stamps, graph.mjs treeSignature). A page open is answered from it at once, even after a restart.
//   - A different signature, or a tree older than TTL_MS, is rebuilt in the background (one build at a time); meanwhile the old tree is sent with
//     `stale: true` and the page asks again a moment later.
//   - The docs layer (titles, folder docs, cross links) is never on the path of the first answer: a fresh build answers with `docsPending: true`
//     (and the previous layer, if any), the docs are scanned right after, and GET .../git/tree?docs=1 waits for that scan and sends the layer.
//   - The scan is incremental: a doc (or a README blurb) is read again only when its blob sha, size or mtime changed (docs.mjs fileKey).
// READ-ONLY toward the repository; the cache file is written atomically (tmp + rename, 0600) and capped in size.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { hotScore, readTreeBase, withDocs } from "./tree.mjs";
import { folderDocs, linkLayer, scanDocs } from "./docs.mjs";

export const CACHE_VERSION = 1;
export const TTL_MS = 30e3;
const FILE_CAP = 64 << 20;

/** The cache file of one repository under `dir`: a hash of its real path (the folder name says nothing about the project). */
export const cacheFileOf = (dir, root) => path.join(dir, `tree-${crypto.createHash("sha1").update(String(root)).digest("hex").slice(0, 16)}.json`);

/** The docs layer of a build from the analysed docs: { links, titles: Map, docs: Map folder -> doc path }. */
const layerOf = (files, entries) => ({ ...linkLayer(files, entries), docs: folderDocs(files) });

/** A docs layer as plain JSON and back. */
const packLayer = (d) => ({ links: d.links, titles: [...d.titles], docs: [...d.docs] });
const unpackLayer = (j) => (j && Array.isArray(j.links) ? { links: j.links, titles: new Map(j.titles ?? []), docs: new Map(j.docs ?? []) } : null);

/**
 * The store of one repository. `file`: the cache file (null: memory only). `build(blurbs)` (tests) replaces readTreeBase.
 * get(sig) -> the tree answer; docs(sig) -> { version, links, titles, docs } once the scan of that build is done; invalidate().
 */
export function createTreeStore(root, { file = null, fail, now = Date.now, ttl = TTL_MS, build = null } = {}) {
  let entry = null; // { sig, version, builtAt, tree, ids, files, sha, docs, prevDocs, docsJob }
  let docCache = new Map(); // path -> { key, title, targets }
  let blurbs = new Map(); // path -> { key, blurb }
  let loaded = false;
  let building = null; // the one running build
  let writing = Promise.resolve();

  const base = build ?? ((b) => readTreeBase(root, { fail, now: now(), blurbs: b }));

  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const st = fs.statSync(file);
      if (st.size > FILE_CAP) return;
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (j?.v !== CACHE_VERSION || j.root !== root || !Array.isArray(j.tree?.nodes)) return;
      docCache = new Map(j.docCache ?? []);
      blurbs = new Map(j.blurbs ?? []);
      const docs = unpackLayer(j.docs);
      entry = { sig: j.sig, version: String(j.builtAt), builtAt: j.builtAt, tree: j.tree, ids: new Set(j.tree.nodes.map((n) => n.id)), files: null, sha: null, docs, prevDocs: null, docsJob: null };
    } catch {
      /* no file yet, or a damaged one: build afresh */
    }
  }

  function persist(e) {
    if (!file || entry !== e || !e.docs) return;
    const body = JSON.stringify({ v: CACHE_VERSION, root, sig: e.sig, builtAt: e.builtAt, tree: e.tree, docs: packLayer(e.docs), docCache: [...docCache], blurbs: [...blurbs] });
    if (body.length > FILE_CAP) return;
    writing = writing.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, body, { mode: 0o600 });
        await fs.promises.rename(tmp, file);
      } catch {
        /* the cache is a bonus */
      }
    });
  }

  /** Scans the docs of a build (after the answer went out) and keeps the layer. */
  function startDocs(e) {
    if (e.docsJob) return e.docsJob;
    e.docsJob = (async () => {
      await new Promise((ok) => setImmediate(ok)); // the tree answer first
      if (!e.files) return e.docs;
      try {
        const { entries } = await scanDocs(root, e.files, { shaOf: e.sha, prev: docCache });
        docCache = entries;
        e.docs = layerOf(e.files, entries);
      } catch {
        e.docs = { links: [], titles: new Map(), docs: folderDocs(e.files) };
      }
      persist(e);
      return e.docs;
    })();
    return e.docsJob;
  }

  /** One build at a time; the new tree replaces the entry when it is done. */
  function rebuild(sig) {
    if (building) return building;
    building = (async () => {
      try {
        const { tree, files, sha } = await base(blurbs);
        const at = now();
        const e = { sig, version: String(at), builtAt: at, tree, ids: new Set(tree.nodes.map((n) => n.id)), files, sha, docs: null, prevDocs: entry ? entry.docs ?? entry.prevDocs : null, docsJob: null };
        entry = e;
        startDocs(e);
        return e;
      } finally {
        building = null;
      }
    })();
    return building;
  }

  /** The answer of an entry: hot recomputed for now, the docs layer (or the previous one while the scan runs), `stale` while a rebuild is due. */
  function answer(e, sig) {
    const t = now();
    for (const n of e.tree.nodes) n.hot = hotScore(n.lastAt, t);
    const layer = e.docs ?? e.prevDocs;
    const body = layer ? withDocs(e.tree, layer) : { ...e.tree, links: [] };
    return { ...body, version: e.version, stale: e.sig !== sig, docsPending: !e.docs };
  }

  return {
    /** The tree for the repo state `sig`: from memory or the file at once; built now only when there is nothing at all. */
    async get(sig) {
      load();
      if (!entry) await rebuild(sig);
      else if (entry.sig !== sig || now() - entry.builtAt > ttl) rebuild(sig).catch(() => {}); // the old tree now, the new one on the next ask
      if (!entry.docs && !entry.docsJob && entry.files) startDocs(entry);
      return answer(entry, sig);
    },
    /** The docs layer of the current build, once its scan is done: { version, links (between drawn nodes), titles, docs } as plain objects. */
    async docs(sig) {
      load();
      if (!entry) await rebuild(sig);
      const e = entry;
      const layer = e.docs ?? (e.files ? await startDocs(e) : e.prevDocs) ?? { links: [], titles: new Map(), docs: new Map() };
      return { version: e.version, links: layer.links.filter((l) => e.ids.has(l.from) && e.ids.has(l.to)), titles: Object.fromEntries(layer.titles), docs: Object.fromEntries(layer.docs) };
    },
    /** A git action moved something: the next ask rebuilds (the current tree is still sent meanwhile). */
    invalidate() {
      if (entry) entry.sig = null;
    },
    /** Tests: wait for the running build, docs scan and file write. */
    async settle() {
      if (building) await building.catch(() => {});
      if (entry?.docsJob) await entry.docsJob;
      await writing;
    },
  };
}
