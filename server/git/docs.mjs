// The docs layer of the files map (server/git/tree.mjs): which tracked markdown file links to which tracked path, the title of each doc, the
// doc of each folder (README / CLAUDE.md / AGENTS.md), and the reader route's file read. READ-ONLY.
//   links: `[x](path)` / `![x](path)`, `[[wikilink]]` / `[[name|alias]]` / `[[name#heading]]`, and plain relative paths in backticks
//          (`src/app.ts`) that exist in the repo. Resolved relative to the linking file (a leading "/" means the repo root), anchors and
//          queries stripped; only targets that are tracked files or folders count, a link to itself does not.
//   budget: every tracked .md is read at most once, shallow files and folder docs first, PER_FILE bytes each and TOTAL bytes in all; a file with a NUL
//           byte is binary and skipped.
//   incremental (scanDocs): a doc is read again only when its blob sha, size or mtime changed; the files map's store (server/git/treestore.mjs) keeps
//           the title and raw link targets of each doc and resolves the links against the current file list on every build.
import fs from "node:fs";
import { safePath, isPlainFile } from "../safepath.mjs";
import { readmeBlurb } from "./tree.mjs";

export const DOC_TOTAL = 4 << 20;
export const DOC_PER_FILE = 256 << 10;
export const READ_CAP = 512 << 10;
const TITLE_MAX = 140;
export const isDoc = (p) => /\.(md|markdown)$/i.test(p);
const FOLDER_DOCS = [/^readme\.(md|markdown)$/i, /^claude\.md$/i, /^agents\.md$/i];

const clip = (s, n = TITLE_MAX) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };

/** The title of a markdown text: its first heading (markdown noise removed), else its first prose line; "" when it has neither. */
export function docTitle(text) {
  const src = String(text ?? "").replace(/^﻿/, "");
  let fence = false;
  for (const raw of src.split(/\r?\n/)) {
    const l = raw.trim();
    if (/^(```|~~~)/.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(l);
    if (h) {
      const s = h[1].replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "").trim();
      if (s) return clip(s);
    }
  }
  return readmeBlurb(src);
}

/** The raw link targets in a markdown text, by kind: [{ kind: "md"|"wiki"|"code", target }] (fenced code blocks are skipped). */
export function extractLinks(text) {
  const out = [];
  let fence = false;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    let m;
    const mdRe = /!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
    while ((m = mdRe.exec(line))) out.push({ kind: "md", target: m[1] });
    const wikiRe = /\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g;
    while ((m = wikiRe.exec(line))) out.push({ kind: "wiki", target: m[1].trim() });
    const codeRe = /`([^`\s]+)`/g;
    while ((m = codeRe.exec(line))) if (/[/.]/.test(m[1]) && /[A-Za-z0-9]/.test(m[1])) out.push({ kind: "code", target: m[1] });
  }
  return out;
}

/** `a/b/../c/./d` -> "a/c/d"; null when it climbs above the repo root or is empty. */
export function normalize(p) {
  const out = [];
  for (const s of p.split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") { if (!out.length) return null; out.pop(); continue; }
    out.push(s);
  }
  return out.length ? out.join("/") : null;
}

/** The index the resolver needs from the tracked file list: the files, the folders, and the .md files by lower-case base name (wikilinks). */
export function linkIndex(files) {
  const tracked = new Set(files);
  const dirs = new Set();
  const byName = new Map();
  for (const p of files) {
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
    if (isDoc(p)) {
      const k = segs[segs.length - 1].replace(/\.(md|markdown)$/i, "").toLowerCase();
      byName.set(k, byName.has(k) ? null : p); // two docs of that name: a wikilink to it is ambiguous
    }
  }
  return { tracked, dirs, byName };
}

/** One link of the file `from` -> the tracked file or folder it points at, or null (external, missing, outside the repo). */
export function resolveLink(from, { kind, target }, idx) {
  let t = String(target ?? "").trim();
  if (!t || t.length > 500) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//") || t.startsWith("#")) return null; // http:, mailto:, an anchor of this file
  t = t.replace(/[?#].*$/, "");
  try { t = decodeURIComponent(t); } catch { /* keep it as written */ }
  if (!t || /[\u0000-\u001f\\]/.test(t)) return null;
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const hit = (p) => (p && p !== from && (idx.tracked.has(p) || idx.dirs.has(p)) ? p : null);
  const rel = (p) => normalize(p.startsWith("/") ? p : dir ? `${dir}/${p}` : p);
  if (kind === "wiki") {
    const r = rel(t);
    const r0 = normalize(t);
    const direct = hit(r) || hit(r && `${r}.md`) || hit(r0) || hit(r0 && `${r0}.md`); // relative to the file, else to the repo root
    if (direct) return direct;
    const named = idx.byName.get(t.replace(/^.*\//, "").replace(/\.(md|markdown)$/i, "").toLowerCase());
    return named && named !== from ? named : null;
  }
  if (kind === "code") return hit(rel(t)) || (t.startsWith("/") ? null : hit(normalize(t))); // relative to the file, else to the repo root
  return hit(rel(t));
}

/** Pure: what the map keeps of one doc's text: its title and its raw link targets (resolved later against the current file list). */
export const analyzeDoc = (text) => ({ title: docTitle(text), targets: extractLinks(text) });

/** Pure: the cross links and titles from the docs' texts. `texts`: Map repo path -> markdown text. -> { links: [{from,to}], titles: Map } */
export function docLinks(files, texts) {
  return linkLayer(files, new Map([...texts].map(([p, t]) => [p, analyzeDoc(t)])));
}

/** Pure: the cross links and titles from analysed docs (`analyzed`: Map repo path -> { title, targets }), resolved against `files`. */
export function linkLayer(files, analyzed) {
  const idx = linkIndex(files);
  const seen = new Set();
  const links = [];
  const titles = new Map();
  for (const [from, a] of analyzed) {
    if (a.title) titles.set(from, a.title);
    for (const l of a.targets) {
      const to = resolveLink(from, l, idx);
      if (!to) continue;
      const k = `${from}\0${to}`;
      if (seen.has(k)) continue;
      seen.add(k);
      links.push({ from, to });
    }
  }
  return { links, titles };
}

/** Each folder's doc for the reader: README.md first, then CLAUDE.md, then AGENTS.md (tracked only). Map folder id ("." = root) -> path. */
export function folderDocs(files) {
  const best = new Map(); // dir -> [rank, path]
  for (const p of files) {
    const i = p.lastIndexOf("/");
    const base = p.slice(i + 1);
    const rank = FOLDER_DOCS.findIndex((re) => re.test(base));
    if (rank < 0) continue;
    const dir = i < 0 ? "." : p.slice(0, i);
    const prev = best.get(dir);
    if (!prev || rank < prev[0]) best.set(dir, [rank, p]);
  }
  return new Map([...best].map(([d, [, p]]) => [d, p]));
}

/** Reads up to `cap` bytes of a tracked file under `root` (no symlinks, a plain file). -> { text, truncated, binary } or null when unreadable. */
export function readCapped(root, p, cap) {
  let fd;
  try {
    const abs = safePath(root, p.split("/"));
    if (!isPlainFile(abs)) return null;
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const buf = Buffer.alloc(cap + 1);
    let n = 0, r;
    while (n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, n)) > 0) n += r;
    const truncated = n > cap;
    let b = buf.subarray(0, Math.min(n, cap));
    if (b.includes(0)) return { text: "", truncated: false, binary: true };
    if (truncated) { let e = b.length; while (e > 0 && (b[e - 1] & 0xc0) === 0x80) e--; if (e > 0 && b[e - 1] >= 0xc0) e--; b = b.subarray(0, e); } // no half character at the cut
    return { text: b.toString("utf8"), truncated, binary: false };
  } catch { return null; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/** The tracked docs in reading order: shallow first, and a folder's own doc before its other docs (the budget goes to what the map shows most). */
function docOrder(files) {
  const rank = (p) => p.split("/").length * 2 + (FOLDER_DOCS.some((re) => re.test(p.slice(p.lastIndexOf("/") + 1))) ? 0 : 1);
  return files.filter(isDoc).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** What identifies one read of a tracked file: its blob in the index plus the size and time of the file on disk (an unstaged edit changes those). null: unreadable. */
export function fileKey(root, p, sha = "") {
  try {
    const st = fs.lstatSync(safePath(root, p.split("/")));
    if (!st.isFile()) return null;
    return `${sha}:${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * The docs layer, incrementally: a doc whose key (fileKey: blob sha + size + mtime) is the same as in `prev` is not read again. Same order and
 * byte budget as readDocs (a reused doc counts its size). Yields to the event loop every few reads, so a big scan never holds up an answer.
 * -> { entries: Map path -> { key, title, targets }, reads }
 */
export async function scanDocs(root, files, { shaOf = new Map(), prev = new Map(), total = DOC_TOTAL, perFile = DOC_PER_FILE } = {}) {
  const entries = new Map();
  let left = total, reads = 0;
  for (const p of docOrder(files)) {
    if (left <= 0) break;
    const key = fileKey(root, p, shaOf.get(p) ?? "");
    if (!key) continue;
    const old = prev.get(p);
    if (old && old.key === key) {
      left -= Math.min(perFile, Number(key.split(":")[1]) || 0);
      entries.set(p, old);
      continue;
    }
    const r = readCapped(root, p, Math.min(perFile, left));
    if (++reads % 16 === 0) await new Promise((ok) => setImmediate(ok));
    if (!r || r.binary) continue;
    left -= Buffer.byteLength(r.text);
    entries.set(p, { key, ...analyzeDoc(r.text) });
  }
  return { entries, reads };
}

/** The docs of a repo: reads the tracked .md files within the budget and answers { links, titles, docs: folderDocs }. */
export function readDocs(root, files, { total = DOC_TOTAL, perFile = DOC_PER_FILE } = {}) {
  const docs = docOrder(files);
  const texts = new Map();
  let left = total;
  for (const p of docs) {
    if (left <= 0) break;
    const r = readCapped(root, p, Math.min(perFile, left));
    if (!r || r.binary) continue;
    left -= Buffer.byteLength(r.text);
    texts.set(p, r.text);
  }
  return { ...docLinks(files, texts), docs: folderDocs(files) };
}
