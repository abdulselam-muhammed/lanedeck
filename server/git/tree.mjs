// The files map, server side: the tracked folders and files of a repository with how recently each was touched. READ-ONLY (git ls-files,
// git log --name-only, plus a 4 KB read of a folder's README).
//   GET /api/p/:p/git/tree  { root:".", nodes:[{ id, kind:"dir"|"file", parent, files (dirs: every tracked file below it), collapsed?, lastAt (ms|null),
//                             lastAuthor, lastSubject, hot (0..1), desc }], truncated, windowDays }  (built here; the page gets only
//                             { nodes:[{ id, kind, parent, files, desc, ... }], truncated, ... }: server/git/graph.mjs wireTree, with an ETag)
// Files: `git ls-files -s -z` (tracked only, with each blob's sha for the incremental docs scan). Beyond MAX_FILES the deepest folders are folded into their ancestor (one node with a count) and
// `truncated` is set. Activity: ONE `git log --since --name-only -z` pass (capped): per path the newest commit; folders take the newest of their
// children. hot = exp(-age / 36 h): about 0.5 a day ago, ~0 after a week, 0 after the window. Description (tooltip, <= 140 chars): a folder's
// README blurb, else its last commit subject; a file's last commit subject. Lanedeck agents' live edits are not drawn here (no cheap source).
// The docs layer (server/git/docs.mjs) adds `title` (.md nodes and folders with a doc), `doc` (a folder's README/CLAUDE.md/AGENTS.md) and
// `links: [{ from, to }]` (markdown links between tracked paths); GET /api/p/:p/git/file?path=<.md> reads one doc for the reader (readDocFile).
// The store (server/git/treestore.mjs) keeps the built tree warm and adds `version`, `stale` (a rebuild is under way: ask again) and
// `docsPending` (the docs layer comes from GET .../git/tree?docs=1).
import fs from "node:fs";
import { git } from "./run.mjs";
import { safePath } from "../safepath.mjs";
import { fileKey, isDoc, readCapped, READ_CAP } from "./docs.mjs";

export const MAX_FILES = 20000;
export const WINDOW_DAYS = 90;
export const HOT_DAYS = 14;
const HOT_TAU_H = 36;
const MAX_COMMITS = 3000;
const MAX_READMES = 1000;
const DESC_MAX = 140;
const US = "\x1f";
export const ROOT = ".";

const clip = (s, n = DESC_MAX) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };

/** `git ls-files -z` -> repo paths (sorted, unique). */
export function parseLsFiles(text) {
  const set = new Set();
  for (const p of text.split("\0")) if (p && p.length < 1000) set.add(p);
  return [...set].sort();
}

/** The records of `git log --name-only -z --format=%x01%ct%x1f%an%x1f%s` -> [{ at (ms), author, subject, files }] (newest first, as git prints). */
export function parseActivity(text) {
  const out = [];
  for (const chunk of text.split("\x01")) {
    if (!chunk) continue;
    const parts = chunk.split("\0");
    const f = (parts.shift() ?? "").split(US);
    const at = Number(f[0]) * 1000;
    if (!Number.isFinite(at) || at <= 0) continue;
    out.push({ at, author: f[1] ?? "", subject: f.slice(2).join(US), files: parts.map((x) => x.replace(/^\n/, "")).filter(Boolean) });
  }
  return out;
}

/** Recent-activity score: 1 now, about 0.5 a day ago, 0 once older than the hot window. */
export function hotScore(at, now = Date.now()) {
  if (!at) return 0;
  const h = (now - at) / 3.6e6;
  if (h > HOT_DAYS * 24) return 0;
  const v = Math.exp(-Math.max(0, h) / HOT_TAU_H);
  return v < 0.01 ? 0 : Math.round(v * 1000) / 1000;
}

/** The first prose line of a README (headings, badges, html, rules and blank lines skipped), markdown noise removed, <= 140 chars. */
export function readmeBlurb(text) {
  for (const raw of String(text ?? "").replace(/^﻿/, "").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || /^(#|<|!\[|\[!\[|---|===|```|~~~|\|)/.test(l) || /^[-=_*\s]+$/.test(l)) continue;
    const s = l.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_>]/g, "").replace(/^[-+]\s+/, "").trim();
    if (s.length >= 3) return clip(s);
  }
  return "";
}

/** The file paths -> how deep the tree may go: the deepest folder depth d for which at most `cap` nodes (files up to depth d, one per deeper folder) remain. */
export function collapseDepth(files, cap = MAX_FILES) {
  if (files.length <= cap) return Infinity;
  const depth = (p) => p.split("/").length - 1; // folder depth of the file: a root file is 0
  let maxD = 0;
  for (const p of files) maxD = Math.max(maxD, depth(p));
  for (let d = maxD - 1; d >= 0; d--) {
    const dirs = new Set();
    let n = 0;
    for (const p of files) {
      if (depth(p) <= d) n++;
      else dirs.add(p.split("/").slice(0, d + 1).join("/"));
    }
    if (n + dirs.size <= cap) return d;
  }
  return 0;
}

/**
 * Pure: the node list from the tracked files and the activity records.
 * `readme(dir)` -> the README blurb of a folder (or ""); it is called for the biggest folders only.
 */
export function buildTree(files, activity, { now = Date.now(), cap = MAX_FILES, readme = () => "" } = {}) {
  const maxD = collapseDepth(files, cap);
  const truncated = maxD !== Infinity;
  const nodes = new Map(); // id -> node
  const dirOf = (id, parent) => {
    let n = nodes.get(id);
    if (!n) { n = { id, kind: "dir", parent, files: 0, lastAt: null, lastAuthor: "", lastSubject: "", hot: 0, desc: "" }; nodes.set(id, n); }
    return n;
  };
  dirOf(ROOT, null);
  const tracked = new Set(files);
  for (const p of files) {
    const segs = p.split("/");
    const dirs = segs.length - 1;
    let parent = ROOT;
    for (let i = 0; i < dirs; i++) {
      const id = segs.slice(0, i + 1).join("/");
      if (i > maxD) break;
      dirOf(id, parent).files++;
      parent = id;
    }
    dirOf(ROOT, null).files++;
    if (dirs <= maxD) nodes.set(p, { id: p, kind: "file", parent, files: 0, lastAt: null, lastAuthor: "", lastSubject: "", hot: 0, desc: "" });
  }
  // activity: newest commit per path, then up the folders
  const touch = (n, c) => {
    if (n.lastAt == null || c.at > n.lastAt) { n.lastAt = c.at; n.lastAuthor = c.author; n.lastSubject = c.subject; }
  };
  const dirMemo = new Map(); // repo path of a file's folder -> kept ancestor ids
  const chain = (p) => {
    const segs = p.split("/");
    const key = segs.slice(0, -1).join("/");
    let c = dirMemo.get(key);
    if (!c) {
      c = [ROOT];
      for (let i = 0; i < segs.length - 1 && i <= maxD; i++) c.push(segs.slice(0, i + 1).join("/"));
      dirMemo.set(key, c);
    }
    return c;
  };
  for (const c of activity) {
    for (const p of c.files) {
      if (!tracked.has(p)) continue;
      const f = nodes.get(p);
      if (f) touch(f, c);
      for (const id of chain(p)) touch(nodes.get(id), c);
    }
  }
  const dirs = [...nodes.values()].filter((n) => n.kind === "dir").sort((a, b) => b.files - a.files);
  let reads = 0;
  for (const n of nodes.values()) n.hot = hotScore(n.lastAt, now);
  for (const n of dirs) {
    let d = "";
    if (reads < MAX_READMES) { reads++; try { d = readme(n.id) || ""; } catch { /* a README is a bonus */ } }
    n.desc = clip(d || n.lastSubject);
  }
  for (const n of nodes.values()) if (n.kind === "file") n.desc = clip(n.lastSubject);
  // folded folders: no children nodes, mark them
  if (truncated) for (const n of dirs) if (n.id !== ROOT && n.id.split("/").length - 1 === maxD) {
    n.collapsed = true; // none of its files has a node of its own
  }
  const list = [...nodes.values()].map((n) => (n.kind === "file" ? { ...n, files: undefined } : n));
  return { root: ROOT, nodes: list, truncated, windowDays: WINDOW_DAYS };
}

/** `git ls-files -s -z` (`<mode> <sha> <stage>\t<path>`) -> { files: repo paths (sorted, unique), sha: Map path -> blob sha }. */
export function parseLsStage(text) {
  const sha = new Map();
  for (const rec of text.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const p = rec.slice(tab + 1);
    const f = rec.slice(0, tab).split(" ");
    if (!p || p.length >= 1000 || !/^[0-9a-f]{40,64}$/i.test(f[1] ?? "")) continue;
    if (!sha.has(p) || f[2] === "0") sha.set(p, f[1]); // a conflicted file is listed per stage: any of them will do
  }
  return { files: [...sha.keys()].sort(), sha };
}

/**
 * The README of a folder as a reader: only tracked README files, read through safePath (no symlinks), first 4 KB. With `cache` (Map path ->
 * { key, blurb }) and `shaOf`, a README whose blob, size and mtime are unchanged is not read again (docs.mjs fileKey).
 */
export function readmeReader(root, files, { cache = null, shaOf = null } = {}) {
  const byDir = new Map();
  for (const p of files) {
    const i = p.lastIndexOf("/");
    const base = p.slice(i + 1);
    if (!/^readme(\.(md|markdown|txt|rst))?$/i.test(base)) continue;
    const dir = i < 0 ? ROOT : p.slice(0, i);
    const prev = byDir.get(dir);
    if (!prev || /\.md$/i.test(base)) byDir.set(dir, p);
  }
  return (dir) => {
    const p = byDir.get(dir);
    if (!p) return "";
    if (cache) {
      const key = fileKey(root, p, shaOf?.get(p) ?? "");
      if (!key) return "";
      const hit = cache.get(p);
      if (hit && hit.key === key) return hit.blurb;
      const blurb = readBlurb(root, p);
      cache.set(p, { key, blurb });
      return blurb;
    }
    return readBlurb(root, p);
  };
}

/** The blurb of one README: its first 4 KB through safePath. */
function readBlurb(root, p) {
  let fd;
  try {
    const abs = safePath(root, p.split("/"));
    fd = fs.openSync(abs, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return readmeBlurb(buf.subarray(0, n).toString("utf8"));
  } catch { return ""; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/**
 * Reads the repo at `root` (the real work tree) and builds the tree WITHOUT its docs layer (the store adds that after the first answer,
 * server/git/treestore.mjs). `blurbs`: the README cache of readmeReader. -> { tree, files, sha: Map path -> blob sha }.
 * `fail(code,status)` makes the error the HTTP layer maps.
 */
export async function readTreeBase(root, { fail, now = Date.now(), blurbs = null }) {
  const ls = await git(root, ["ls-files", "-z", "-s", "--full-name"], { timeout: 30000, maxBytes: 48 << 20 });
  if (ls.code === -2) throw fail("timeout", 504);
  if (ls.code !== 0) throw fail("git-failed", 500);
  const { files, sha } = parseLsStage(ls.out);
  const since = new Date(now - WINDOW_DAYS * 864e5).toISOString();
  const lg = await git(root, ["log", "--no-color", "--decorate=no", "--no-merges", `--since=${since}`, "-n", String(MAX_COMMITS), "--name-only", "-z", "--format=%x01%ct%x1f%an%x1f%s"], { timeout: 30000, maxBytes: 16 << 20 });
  // a repo with no commit yet fails here: the tree is still fine, only cold
  const activity = lg.code === 0 || lg.truncated ? parseActivity(lg.out) : [];
  const tree = buildTree(files, activity, { now, readme: readmeReader(root, files, { cache: blurbs, shaOf: sha }) });
  if (ls.truncated) tree.truncated = true;
  return { tree, files, sha };
}

/** The last commits that touched one path (a file or a folder): [{ sha, at (ms), author, subject }]. `p` must be a valid repo path (checked by the caller). */
export async function readPathLog(root, p, { fail, limit = 8 }) {
  const r = await git(root, ["--literal-pathspecs", "log", "--no-color", "--decorate=no", "-n", String(limit), "-z", "--format=%H%x1f%ct%x1f%an%x1f%s", "--", p], { timeout: 15000 });
  if (r.code === -2) throw fail("timeout", 504);
  if (r.code !== 0) return []; // no commit yet
  const out = [];
  for (const rec of r.out.split("\0")) {
    const f = rec.replace(/^\n/, "").split(US);
    if (f.length < 4 || !/^[0-9a-f]{40}$/i.test(f[0])) continue;
    out.push({ sha: f[0], at: Number(f[1]) * 1000, author: f[2], subject: f.slice(3).join(US) });
  }
  return out;
}

/**
 * Pure: the tree with its docs layer: `title` on every read .md node and on a folder with a doc, `doc` (the repo path the reader opens)
 * on such a folder, and `links` [{ from, to }] between nodes that are drawn (a folded target is dropped).
 */
export function withDocs(t, { links, titles, docs }) {
  const ids = new Set(t.nodes.map((n) => n.id));
  for (const n of t.nodes) {
    delete n.title; // a layer from an older build may have set them
    delete n.doc;
    if (n.kind === "file" && titles.has(n.id)) n.title = titles.get(n.id);
    if (n.kind === "dir" && docs.has(n.id)) {
      n.doc = docs.get(n.id);
      if (titles.has(n.doc)) n.title = titles.get(n.doc);
    }
  }
  return { ...t, links: links.filter((l) => ids.has(l.from) && ids.has(l.to)) };
}

/** The text of one tracked markdown file for the reader: { path, text, truncated }. `p` must be a valid repo path (checked by the caller). */
export async function readDocFile(root, p, { fail }) {
  if (!isDoc(p)) throw fail("bad-path");
  const ls = await git(root, ["--literal-pathspecs", "ls-files", "-z", "--full-name", "--", p], { timeout: 10000, maxBytes: 1 << 20 });
  if (ls.code === -2) throw fail("timeout", 504);
  if (ls.code !== 0 || !parseLsFiles(ls.out).includes(p)) throw fail("not-found", 404); // tracked files only (a folder is not one)
  const r = readCapped(root, p, READ_CAP);
  if (!r) throw fail("not-found", 404);
  if (r.binary) throw fail("bad-path");
  return { path: p, text: r.text, truncated: r.truncated };
}
