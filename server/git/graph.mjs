// The Git graph, server side. READ-ONLY: it only runs git log / for-each-ref / status / diff-tree / diff / rev-parse / stash list (server/git/run.mjs).
//   GET /api/p/:p/git/graph?skip=0&limit=200[&ref=<name>][&layout=1]
//        { head:{branch|null,sha|null}, wip:{staged,unstaged,untracked,conflicted}|null, commits:[{sha,parents,author,email,date,subject,refs:[{name,kind,current}]}], hasMore,
//          [rows, maxLanes when layout=1: the lane layout of THIS page, continued from the page before (server/git/layout.mjs); the lane state stays on the server] }
//   GET /api/p/:p/git/commit/:sha (or WIP: the working tree, files carry `area`)   { sha, parents, author, email, date, subject, body, files:[{path,oldPath?,status,additions,deletions,binary}], filesTruncated }
//   GET /api/p/:p/git/diff?sha=<sha|WIP>&path=<path>[&oldPath=<old name of a renamed file>][&area=staged|unstaged (WIP only)]   { diff, truncated, binary }
//   GET /api/p/:p/git/changes       { files:[{path,oldPath?,status,area,additions,deletions,binary}], filesTruncated, stashes:[{sha,ref,date,subject}], stashCount }
//                                   the source control panel: staged / changes / untracked / conflicts (a file can be in two), and `git stash list`
//   GET /api/p/:p/git/tree      the tracked folders and files with recent activity and doc links, for the files map (server/git/tree.mjs), kept
//                                   warm in memory and on disk (server/git/treestore.mjs); ?docs=1: the docs layer alone, once it is scanned
//   GET /api/p/:p/git/file?path=<tracked .md>   { path, text, truncated }: one doc for the files map reader (512 KB cap)
//   GET /api/p/:p/git/branches      { head, local:[{name,sha,upstream,ahead,behind,gone,current,date,subject,author,email,agents}], remote:[...], tags:[...] }
//   GET /api/p/:p/git/avatars?shas=<sha,sha,...>   { avatars: { "<email>": { url|null, login|null, name, bot } } }: the pictures of those commits' authors (server/git/avatars.mjs)
// Order: `git log --topo-order`. It never shows a parent before ALL its children, and it keeps a branch's commits together instead of
// interleaving branches by date (--date-order does), so the lanes stay few, and the order is the same on every page and every call
// until a ref moves (so --skip paging is stable).
// Caching: the commit pages are kept per project until a ref moves (a stat of HEAD, packed-refs and every folder under refs/ is the
// signature: git replaces a ref file by a rename, which changes its folder's mtime) or 30 s pass. The working-tree status (WIP) is
// cached for 2 s only. Errors: { error: <code>, message: <text in the interface language> } (keys git.err.*).
import fs from "node:fs";
import path from "node:path";
import { git } from "./run.mjs";
import { createAvatars } from "./avatars.mjs";
import { layoutGraph, emptyState } from "./layout.mjs";
import { realRoot, safePath } from "../safepath.mjs";
import { ts } from "../i18n/server.mjs";
import { readDocFile, readPathLog } from "./tree.mjs";
import { cacheFileOf, createTreeStore } from "./treestore.mjs";
import { sendJsonTagged } from "../etag.mjs";

export const MAX_LIMIT = 500;
export const DIFF_CAP = 400 * 1024;
const MAX_FILES = 2000;
const MAX_REFS_PER_COMMIT = 30;
const TTL_MS = 30e3, WIP_TTL_MS = 2e3, ROOT_TTL_MS = 60e3;
const SHA = /^[0-9a-f]{4,40}$/i;
const US = "\x1f";

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

// ---------- parsing (pure, exported for the tests) ----------

/** The records of `git log -z --format=%H%x1f%P%x1f%aI%x1f%ae%x1f%an%x1f%s`. The subject is last, so it may hold anything but NUL. */
export function parseLog(text) {
  const out = [];
  for (const rec of text.split("\0")) {
    if (!rec) continue;
    const f = rec.replace(/^\n/, "").split(US);
    if (f.length < 6 || !SHA.test(f[0])) continue;
    out.push({ sha: f[0], parents: f[1] ? f[1].split(" ") : [], date: f[2], email: f[3], author: f[4], subject: f.slice(5).join(US) });
  }
  return out;
}

/** `[ahead 2, behind 1]` / `[gone]` (for-each-ref %(upstream:track)). */
export function parseTrack(s) {
  const a = /ahead (\d+)/.exec(s || ""), b = /behind (\d+)/.exec(s || "");
  return { ahead: a ? +a[1] : 0, behind: b ? +b[1] : 0, gone: /gone/.test(s || "") };
}

/** `git status --porcelain=v1 -z` -> counts. A file that is staged and changed again counts in both. */
export function parseStatus(text) {
  const w = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1];
    if (x === "R" || x === "C" || y === "R" || y === "C") i++; // the next field is the original path
    if (x === "?" && y === "?") { w.untracked++; continue; }
    if (x === "!") continue;
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) { w.conflicted++; continue; }
    if (x !== " ") w.staged++;
    if (y !== " ") w.unstaged++;
  }
  return w;
}

/** `git status --porcelain=v1 -z` -> the changed files [{ path, oldPath?, status, area }]: area "conflicted" | "staged" | "unstaged" | "untracked".
 *  A file that is staged and changed again is listed once, as "staged" if its work-tree side is clean, else "unstaged" (the diff against HEAD shows both). */
export function parseStatusFiles(text) {
  const out = [];
  const parts = text.split("\x00");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1];
    const file = e.slice(3);
    let oldPath;
    if (x === "R" || x === "C" || y === "R" || y === "C") oldPath = parts[++i];
    if (x === "!") continue;
    if (x === "?" && y === "?") { out.push({ path: file, status: "?", area: "untracked" }); continue; }
    const conflicted = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    const status = (y !== " " ? y : x) === "?" ? "M" : y !== " " ? y : x;
    out.push({ path: file, ...(oldPath ? { oldPath } : {}), status: conflicted ? "U" : status, area: conflicted ? "conflicted" : y !== " " ? "unstaged" : "staged" });
  }
  return out;
}

/** `git status --porcelain=v1 -z` -> the raw entries [{ path, oldPath?, x, y }]: x is the index side, y the working-tree side ("?" "?": untracked). */
export function parseStatusEntries(text) {
  const out = [];
  const parts = text.split("\x00");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1];
    let oldPath;
    if (x === "R" || x === "C" || y === "R" || y === "C") oldPath = parts[++i];
    if (x === "!") continue;
    out.push({ path: e.slice(3), ...(oldPath ? { oldPath } : {}), x, y });
  }
  return out;
}

/** The working tree as the source control panel lists it: a file staged and changed again is in BOTH lists (its staged change and
 *  its newer one), as `git status` says it. -> [{ path, oldPath?, status, area }], area "conflicted" | "staged" | "unstaged" | "untracked". */
export function changeLists(entries) {
  const out = [];
  for (const e of entries) {
    if (e.x === "?" && e.y === "?") { out.push({ path: e.path, status: "?", area: "untracked" }); continue; }
    if (e.x === "U" || e.y === "U" || (e.x === "A" && e.y === "A") || (e.x === "D" && e.y === "D")) { out.push({ path: e.path, status: "U", area: "conflicted" }); continue; }
    if (e.x !== " ") out.push({ path: e.path, ...(e.oldPath && (e.x === "R" || e.x === "C") ? { oldPath: e.oldPath } : {}), status: e.x, area: "staged" });
    if (e.y !== " ") out.push({ path: e.path, status: e.y, area: "unstaged" });
  }
  return out;
}

/** `git stash list -z --format=%H%x1f%gd%x1f%aI%x1f%s` -> [{ sha, ref, date, subject }] (newest first, as git lists them). */
export function parseStashes(text) {
  const out = [];
  for (const rec of text.split("\0")) {
    const f = rec.replace(/^\n/, "").split(US);
    if (f.length < 4 || !SHA.test(f[0])) continue;
    out.push({ sha: f[0], ref: f[1], date: f[2], subject: f.slice(3).join(US) });
  }
  return out;
}

/** `diff-tree --name-status -z` -> [{ status, path, oldPath? }]. */
export function parseNameStatus(text) {
  const t = text.split("\0");
  const out = [];
  for (let i = 0; i < t.length; i++) {
    const s = t[i];
    if (!s) continue;
    const letter = s[0];
    if (letter === "R" || letter === "C") { out.push({ status: letter, oldPath: t[i + 1], path: t[i + 2] }); i += 2; }
    else { out.push({ status: letter, path: t[i + 1] }); i += 1; }
  }
  return out.filter((f) => f.path != null);
}

/** `diff-tree --numstat -z` -> Map(path -> { additions, deletions, binary }). */
export function parseNumstat(text) {
  const t = text.split("\0");
  const m = new Map();
  for (let i = 0; i < t.length; i++) {
    const r = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(t[i]);
    if (!r) continue;
    let p = r[3];
    if (p === "") { p = t[i + 2]; i += 2; } // a rename: the two names follow as their own fields
    const binary = r[1] === "-";
    m.set(p, { additions: binary ? 0 : +r[1], deletions: binary ? 0 : +r[2], binary });
  }
  return m;
}

/** The lines of `for-each-ref` (refname, object, peeled object) -> Map(sha -> refs[]). A tag points at its peeled commit. */
export function parseRefs(text, branch) {
  const bySha = new Map();
  const add = (sha, ref) => { const l = bySha.get(sha) ?? []; l.push(ref); bySha.set(sha, l); };
  for (const line of text.split("\n")) {
    const [name, obj, peeled] = line.split(US);
    if (!name || !obj) continue;
    let m;
    if ((m = /^refs\/heads\/(.+)$/.exec(name))) add(obj, { name: m[1], kind: "local", current: m[1] === branch });
    else if ((m = /^refs\/remotes\/(.+)$/.exec(name))) { if (!/\/HEAD$/.test(m[1])) add(obj, { name: m[1], kind: "remote", current: false }); }
    else if ((m = /^refs\/tags\/(.+)$/.exec(name))) add(peeled || obj, { name: m[1], kind: "tag", current: false });
  }
  const rank = { head: 0, local: 1, remote: 2, tag: 3 };
  for (const l of bySha.values()) l.sort((a, b) => (rank[a.kind] - rank[b.kind]) || (+b.current - +a.current) || a.name.localeCompare(b.name));
  return bySha;
}

/** A ref name the user may ask for: a short name that git itself accepts. */
export async function validRef(root, name) {
  if (typeof name !== "string" || !name || name.length > 200 || name.startsWith("-") || /[\u0000-\u001f\u007f]/.test(name)) return false;
  return (await git(root, ["check-ref-format", "--allow-onelevel", name], { timeout: 5000 })).code === 0;
}

/** A path inside the repo as git writes it: "/" separators, relative, no `..`, no control characters. */
export function validRepoPath(p) {
  if (typeof p !== "string" || !p || p.length > 1000 || /[\u0000-\u001f\u007f\\]/.test(p) || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  return p.split("/").every((x) => x && x !== "." && x !== "..");
}

// ---------- the repository of a project ----------

/** `rev-parse` of the repo: the work tree, the git dir, the common git dir (they differ in a linked worktree). null: not a repo. */
export async function repoInfo(folder) {
  let root;
  try { root = realRoot(folder); } catch { return null; }
  const r = await git(root, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--is-bare-repository"], { timeout: 8000 });
  if (r.code !== 0) return null;
  const [top, gitDir, common, bare] = r.out.trim().split(/\r?\n/);
  if (!top || !gitDir) return null;
  return { root, gitDir, commonDir: path.resolve(root, common || gitDir), bare: bare === "true" };
}

function stampOf(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }
/** A cheap fingerprint of "no ref moved": mtimes of HEAD, packed-refs and every folder under refs/ (capped). */
export function signature(info) {
  const parts = [stampOf(path.join(info.gitDir, "HEAD")), stampOf(path.join(info.commonDir, "packed-refs")), stampOf(path.join(info.commonDir, "HEAD"))];
  const stack = [path.join(info.commonDir, "refs")];
  let n = 0;
  while (stack.length && n < 500) {
    const d = stack.pop();
    n++;
    parts.push(stampOf(d));
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) if (e.isDirectory()) stack.push(path.join(d, e.name));
  }
  return parts.join(",");
}

/** The files map's signature: the refs (signature) plus the index stamp (a staged add or remove changes the tracked files without moving a ref). */
export function treeSignature(info) {
  let idx = "0";
  try {
    const s = fs.statSync(path.join(info.gitDir, "index"));
    idx = `${s.mtimeMs},${s.size}`;
  } catch {
    /* no index yet */
  }
  return `${signature(info)}|${idx}`;
}

/** The readers of ONE project folder. `agentsOf()` (optional) -> [{ id, title, branch }]; `treeCacheDir` (optional): where the files map keeps its tree between runs. */
export function createReader(folder, { agentsOf, treeCacheDir = null } = {}) {
  let info = null, infoAt = 0;
  let store = null, storeRoot = null; // the files map's tree store (server/git/treestore.mjs), per work tree
  const pages = new Map(); // key -> { sig, at, promise }
  const states = new Map(); // `${sig}|${ref}|${offset}` -> layout state after that many commits
  let wipCache = null;

  async function repo() {
    if (!info || Date.now() - infoAt > ROOT_TTL_MS) { info = await repoInfo(folder); infoAt = Date.now(); }
    if (!info) throw fail("no-repo", 404);
    return info;
  }
  /** Cached while the refs have not moved (and for at most TTL_MS). */
  function cached(key, sig, make) {
    const hit = pages.get(key);
    if (hit && hit.sig === sig && Date.now() - hit.at < TTL_MS) return hit.promise;
    const promise = make();
    pages.set(key, { sig, at: Date.now(), promise });
    promise.catch(() => { if (pages.get(key)?.promise === promise) pages.delete(key); });
    if (pages.size > 40) for (const k of pages.keys()) { pages.delete(k); if (pages.size <= 30) break; }
    return promise;
  }
  const must = (r) => { if (r.code === -2) throw fail("timeout", 504); if (r.code !== 0) throw fail("git-failed", 500); return r; };

  async function headOf(root) {
    const [sha, br] = await Promise.all([git(root, ["rev-parse", "--verify", "-q", "HEAD"], { timeout: 8000 }), git(root, ["symbolic-ref", "-q", "--short", "HEAD"], { timeout: 8000 })]);
    return { branch: br.code === 0 ? br.out.trim() || null : null, sha: sha.code === 0 ? sha.out.trim() || null : null };
  }

  async function wipOf(root, bare) {
    if (bare) return null;
    if (wipCache && Date.now() - wipCache.at < WIP_TTL_MS) return wipCache.value;
    const r = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { timeout: 15000, maxBytes: 8 << 20 });
    const value = r.code === 0 ? parseStatus(r.out) : null;
    wipCache = { at: Date.now(), value };
    return value;
  }

  async function logPage(root, { ref, skip, limit }) {
    const head = await headOf(root);
    let starts;
    if (ref) {
      if (!(await validRef(root, ref))) throw fail("bad-ref");
      const r = await git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { timeout: 8000 });
      if (r.code !== 0) throw fail("bad-ref", 404);
      starts = [r.out.trim()];
    } else starts = ["--branches", "--remotes", "--tags", ...(head.sha ? ["HEAD"] : [])];
    const [log, refs] = await Promise.all([
      git(root, ["log", "--topo-order", "--no-color", "--decorate=no", "-z", "--format=%H%x1f%P%x1f%aI%x1f%ae%x1f%an%x1f%s", `--skip=${skip}`, "-n", String(limit + 1), ...starts], { timeout: 30000 }),
      git(root, ["for-each-ref", "--format=%(refname)%1f%(objectname)%1f%(*objectname)"], { timeout: 15000 }),
    ]);
    must(log);
    must(refs);
    const bySha = parseRefs(refs.out, head.branch);
    if (head.sha && !head.branch) { const l = bySha.get(head.sha) ?? []; l.unshift({ name: "HEAD", kind: "head", current: true }); bySha.set(head.sha, l); }
    let commits = parseLog(log.out);
    const hasMore = commits.length > limit;
    commits = commits.slice(0, limit).map((c) => ({ ...c, refs: (bySha.get(c.sha) ?? []).slice(0, MAX_REFS_PER_COMMIT) }));
    return { head, commits, hasMore };
  }

  /** The working tree against HEAD as a file list (the detail of the WIP row): the same shape as commit().files, plus `area`. */
  async function wip() {
    const info = await repo();
    if (info.bare) throw fail("no-worktree", 404);
    const root = info.root;
    const head = await headOf(root);
    const [st, num] = await Promise.all([
      git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { timeout: 15000, maxBytes: 8 << 20 }),
      git(root, ["diff", ...(head.sha ? ["HEAD"] : ["--cached"]), "--numstat", "-M", "-z", "--no-color", "--no-ext-diff", "--no-textconv"], { timeout: 20000, maxBytes: 8 << 20 }),
    ]);
    must(st);
    const stats = num.code === 0 ? parseNumstat(num.out) : new Map();
    const all = parseStatusFiles(st.out);
    const files = all.slice(0, MAX_FILES).map((e) => ({ ...e, ...(stats.get(e.path) ?? { additions: 0, deletions: 0, binary: false }) }));
    return { sha: "WIP", parents: head.sha ? [head.sha] : [], author: "", email: "", date: "", subject: "", body: "", files, filesTruncated: all.length > MAX_FILES };
  }

  /** The source control panel's lists: the changed files by area (a file staged and changed again is in both lists, each with its own
   *  +/-: staged = index vs HEAD, unstaged = working tree vs index) and the stashes (read only). Never cached: it is what the user just did. */
  async function changes() {
    const info = await repo();
    if (info.bare) throw fail("no-worktree", 404);
    const root = info.root;
    const num = ["--numstat", "-z", "--no-color", "--no-ext-diff", "--no-textconv"];
    const [st, inIndex, inTree, stash] = await Promise.all([
      git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { timeout: 15000, maxBytes: 8 << 20 }),
      git(root, ["diff", "--cached", "-M", ...num], { timeout: 20000, maxBytes: 8 << 20 }),
      git(root, ["diff", ...num], { timeout: 20000, maxBytes: 8 << 20 }),
      git(root, ["stash", "list", "-z", "--format=%H%x1f%gd%x1f%aI%x1f%s"], { timeout: 8000, maxBytes: 1 << 20 }),
    ]);
    must(st);
    const staged = inIndex.code === 0 ? parseNumstat(inIndex.out) : new Map();
    const unstaged = inTree.code === 0 ? parseNumstat(inTree.out) : new Map();
    const none = { additions: 0, deletions: 0, binary: false };
    const all = changeLists(parseStatusEntries(st.out));
    const files = all.slice(0, MAX_FILES).map((f) => ({ ...f, ...((f.area === "staged" ? staged : f.area === "unstaged" ? unstaged : null)?.get(f.path) ?? none) }));
    const stashes = stash.code === 0 ? parseStashes(stash.out) : [];
    return { files, filesTruncated: all.length > MAX_FILES, stashes: stashes.slice(0, 50), stashCount: stashes.length };
  }

  return {
    changes,
    /** Forget every cached page, layout and status: an action just moved a ref or the working tree (server/git/actions.mjs). */
    invalidate() { pages.clear(); states.clear(); wipCache = null; info = null; store?.invalidate(); },

    async graph({ skip = 0, limit = 200, ref = null, layout = false } = {}) {
      const info = await repo();
      skip = Math.max(0, Math.min(1e6, Math.trunc(Number(skip)) || 0));
      limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(Number(limit)) || 200));
      const sig = signature(info);
      const [page, wip] = await Promise.all([cached(`g|${ref ?? ""}|${skip}|${limit}`, sig, () => logPage(info.root, { ref, skip, limit })), wipOf(info.root, info.bare)]);
      const out = { head: page.head, wip, commits: page.commits, hasMore: page.hasMore };
      if (layout) {
        let state = skip === 0 ? emptyState() : states.get(`${sig}|${ref ?? ""}|${skip}`);
        if (!state) { // not laid out in this process yet: lay out everything before `skip` (capped), the page itself comes after
          const n = Math.min(skip, 20000);
          const before = await cached(`g|${ref ?? ""}|0|${n}|all`, sig, () => logPage(info.root, { ref, skip: 0, limit: n }));
          state = layoutGraph(before.commits.slice(0, n)).state;
        }
        const l = layoutGraph(page.commits, { state });
        states.set(`${sig}|${ref ?? ""}|${skip + page.commits.length}`, l.state);
        if (states.size > 200) states.delete(states.keys().next().value);
        out.rows = l.rows; out.maxLanes = l.maxLanes; // the lane state stays here (`states`): the page never sends it back
      }
      return out;
    },

    async commit(sha) {
      if (sha === "WIP") return wip();
      if (typeof sha !== "string" || !SHA.test(sha)) throw fail("bad-sha");
      const info = await repo();
      const root = info.root;
      const res = await git(root, ["rev-parse", "--verify", "-q", `${sha}^{commit}`], { timeout: 8000 });
      if (res.code !== 0) throw fail("not-found", 404);
      const full = res.out.trim();
      return cached(`c|${full}`, signature(info), async () => {
        const show = must(await git(root, ["show", "-s", "--no-color", "-z", "--format=%H%x1f%P%x1f%aI%x1f%ae%x1f%an%x1f%s%x1f%b", full], { timeout: 15000 }));
        const f = show.out.split("\0")[0].split(US);
        const parents = f[1] ? f[1].split(" ") : [];
        const base = parents.length ? [parents[0], full] : ["--root", full]; // a merge is shown against its first parent
        const common = ["diff-tree", "-r", "-M", "--no-commit-id", "-z", "--no-ext-diff", "--no-textconv"];
        const [ns, num] = await Promise.all([git(root, [...common, "--name-status", ...base], { timeout: 20000 }), git(root, [...common, "--numstat", ...base], { timeout: 20000 })]);
        must(ns); must(num);
        const stats = parseNumstat(num.out);
        const all = parseNameStatus(ns.out);
        const files = all.slice(0, MAX_FILES).map((e) => {
          const s = stats.get(e.path) ?? { additions: 0, deletions: 0, binary: false };
          return { path: e.path, ...(e.oldPath ? { oldPath: e.oldPath } : {}), status: e.status, ...s };
        });
        return { sha: full, parents, author: f[4] ?? "", email: f[3] ?? "", date: f[2] ?? "", subject: f[5] ?? "", body: (f.slice(6).join(US) || "").trim(), files, filesTruncated: all.length > MAX_FILES };
      });
    },

    /** The unified diff of one file of a commit, or of the working tree (sha "WIP"): against HEAD, or with `area` "staged" the index
     *  against HEAD and "unstaged" the working tree against the index (the two halves the source control panel lists apart). */
    async diff(sha, file, oldPath, area = null) {
      if (typeof sha !== "string" || !(sha === "WIP" || SHA.test(sha))) throw fail("bad-sha");
      if (!validRepoPath(file) || (oldPath != null && oldPath !== "" && !validRepoPath(oldPath))) throw fail("bad-path");
      if (area != null && area !== "" && !["staged", "unstaged", "untracked", "conflicted"].includes(area)) throw fail("bad-request");
      const info = await repo();
      const root = info.root;
      const lit = "--literal-pathspecs"; // a file name is never a pathspec pattern
      const paths = oldPath && oldPath !== file ? [file, oldPath] : [file];
      const flags = ["--no-color", "--no-ext-diff", "--no-textconv", "-U3"];
      const opt = { timeout: 15000, maxBytes: DIFF_CAP + 1 };
      let r;
      if (sha === "WIP") {
        if (info.bare) throw fail("no-worktree", 404);
        const un = await git(root, [lit, "ls-files", "--others", "--exclude-standard", "-z", "--", file], { timeout: 10000 });
        if (un.code === 0 && un.out) {
          try { safePath(root, file.split("/")); } catch { throw fail("bad-path"); }
          r = await git(root, ["diff", "--no-index", ...flags, "--", "/dev/null", file], opt);
          if (r.code === 1) r = { ...r, code: 0 }; // --no-index exits 1 when the files differ
        } else if (area === "staged") {
          r = await git(root, [lit, "diff", "--cached", "-M", ...flags, "--", ...paths], opt);
        } else if (area === "unstaged") {
          r = await git(root, [lit, "diff", ...flags, "--", file], opt);
        } else {
          const head = await headOf(root);
          r = await git(root, [lit, "diff", ...(head.sha ? ["HEAD"] : ["--cached"]), "-M", ...flags, "--", ...paths], opt);
        }
      } else {
        const res = await git(root, ["rev-parse", "--verify", "-q", `${sha}^{commit}`], { timeout: 8000 });
        if (res.code !== 0) throw fail("not-found", 404);
        const full = res.out.trim();
        const par = await git(root, ["rev-parse", "--verify", "-q", `${full}^1`], { timeout: 8000 });
        r = await git(root, [lit, "diff-tree", "-p", "-r", "-M", ...flags, "--no-commit-id", ...(par.code === 0 ? [par.out.trim(), full] : ["--root", full]), "--", ...paths], opt);
      }
      must(r);
      let diff = r.out;
      const truncated = r.truncated || Buffer.byteLength(diff) > DIFF_CAP;
      if (truncated) diff = Buffer.from(diff).subarray(0, DIFF_CAP).toString("utf8").replace(/\n[^\n]*$/, "\n");
      return { diff, truncated, binary: /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff) };
    },

    /** The files map: tracked folders and files with their latest activity and doc links (server/git/tree.mjs), answered at once from the
     *  tree store (memory, then the cache file) and rebuilt in the background when the repo moved; `docs`: the docs layer, once scanned. */
    async tree({ docs = false } = {}) {
      const info = await repo();
      if (info.bare) throw fail("no-worktree", 404);
      if (!store || storeRoot !== info.root) {
        store = createTreeStore(info.root, { fail, file: treeCacheDir ? cacheFileOf(treeCacheDir, info.root) : null });
        storeRoot = info.root;
      }
      const sig = treeSignature(info);
      return docs ? store.docs(sig) : store.get(sig);
    },
    /** Tests: wait for the files map's background build, docs scan and cache write. */
    async treeSettled() {
      await store?.settle();
    },

    /** The last commits of one tracked path (the files map reader). */
    async pathLog(p) {
      if (!validRepoPath(p)) throw fail("bad-path");
      const info = await repo();
      if (info.bare) throw fail("no-worktree", 404);
      return { commits: await readPathLog(info.root, p, { fail }) };
    },

    /** One tracked markdown file for the files map's reader (server/git/tree.mjs readDocFile): { path, text, truncated }, at most 512 KB. */
    async docFile(p) {
      if (!validRepoPath(p)) throw fail("bad-path");
      const info = await repo();
      if (info.bare) throw fail("no-worktree", 404);
      return readDocFile(info.root, p, { fail });
    },

    /** The author (name + address) of each commit in `shas` (validated, at most 300), for the avatars. Unknown commits are skipped. */
    async authors(shas) {
      const list = [...new Set(shas)].filter((x) => /^[0-9a-f]{4,40}$/i.test(x)).slice(0, 300);
      if (!list.length) return [];
      const info = await repo();
      const r = await git(info.root, ["log", "--no-walk=unsorted", "--ignore-missing", "--no-color", "-z", "--format=%H%x1f%ae%x1f%an", ...list, "--"], { timeout: 15000 });
      if (r.code !== 0) return [];
      return r.out.split(String.fromCharCode(0)).filter(Boolean).map((l) => { const [sha, email, name] = l.split(US); return { sha, email: email ?? "", name: name ?? "" }; });
    },

    async branches() {
      const info = await repo();
      const root = info.root;
      const base = await cached("b", signature(info), async () => {
        const head = await headOf(root);
        const r = must(await git(root, ["for-each-ref", "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(creatordate:iso-strict)%1f%(contents:subject)%1f%(authorname)%1f%(authoremail:trim)", "refs/heads", "refs/remotes", "refs/tags"], { timeout: 15000 }));
        const local = [], remote = [], tags = [];
        for (const line of r.out.split("\n")) {
          const [name, obj, peeled, upstream, track, date, subject, author, email] = line.split(US);
          if (!name || !obj) continue;
          const row = { sha: peeled || obj, date: date || null, subject: subject ?? "", author: peeled ? "" : author ?? "", email: peeled ? "" : email ?? "" };
          let m;
          if ((m = /^refs\/heads\/(.+)$/.exec(name))) local.push({ name: m[1], ...row, upstream: upstream || null, ...parseTrack(track), current: m[1] === head.branch });
          else if ((m = /^refs\/remotes\/(.+)$/.exec(name))) { if (!/\/HEAD$/.test(m[1])) remote.push({ name: m[1], ...row }); }
          else if ((m = /^refs\/tags\/(.+)$/.exec(name))) tags.push({ name: m[1], ...row });
        }
        local.sort((a, b) => (+b.current - +a.current) || (b.date ?? "").localeCompare(a.date ?? ""));
        remote.sort((a, b) => a.name.localeCompare(b.name));
        tags.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
        return { head, local, remote, tags };
      });
      // Which lanedeck agents worked on a branch: the agents' own branch (server/agentbranch.mjs), read live, never cached here.
      let list = [];
      if (agentsOf) { try { list = (await agentsOf()) ?? []; } catch { /* the agents are a bonus */ } }
      return { ...base, local: base.local.map((x) => ({ ...x, agents: list.filter((a) => a.branch === x.name).map((a) => ({ id: a.id, title: a.title })) })) };
    },
  };
}

// ---------- HTTP ----------

/**
 * The files map as the page gets it (issue #97), with an ETag (a reopened map that did not change is a 304): a node without its
 * latest commit's time, author and subject (the page shows `desc`, which carries that subject), its heat and its folded flag;
 * no root or window. The tree store keeps them (the tests and `desc` use them).
 */
export function wireTree(t) {
  if (!t || !Array.isArray(t.nodes)) return t;
  const { root, windowDays, nodes, ...rest } = t;
  void root; void windowDays;
  return { ...rest, nodes: nodes.map(({ lastAt, lastAuthor, lastSubject, hot, collapsed, ...n }) => (void lastAt, void lastAuthor, void lastSubject, void hot, void collapsed, n)) };
}
const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const KNOWN = new Set(["no-repo", "bad-ref", "bad-sha", "bad-path", "not-found", "timeout", "no-worktree", "git-failed", "bad-request"]);

/**
 * GET /api/git/{graph,commit/<sha>,diff,branches} (the project is picked by /api/p/<id>/ in server/index.mjs).
 * `projectOf(pid)` -> the project config; `agentsOf(pid)` (optional) -> [{ id, title, branch }]; `avatars` (optional) -> createAvatars(...), default: noreply addresses only.
 */
export function createGitApi({ projectOf, agentsOf, avatars = createAvatars(), treeCacheDir = null }) {
  const readers = new Map(); // folder -> reader
  const readerOf = (pid) => {
    const P = projectOf(pid);
    if (!P?.repoPath) return null;
    let r = readers.get(P.repoPath);
    if (!r) { r = createReader(P.repoPath, { agentsOf: agentsOf ? () => agentsOf(pid) : undefined, treeCacheDir }); readers.set(P.repoPath, r); }
    return r;
  };
  return {
    /** Drop the caches of a project's repository (after a git action). */
    invalidate(pid) { const P = projectOf(pid); if (P?.repoPath) readers.get(P.repoPath)?.invalidate(); },
    async handle(req, res, url, pid) {
      const m = /^\/api\/git\/(graph|diff|branches|avatars|changes|tree|file|commit\/([^/]+))$/.exec(url.pathname);
      if (!m) return false;
      try {
        if (req.method !== "GET") throw fail("bad-request", 405);
        const r = readerOf(pid);
        if (!r) throw fail("no-repo", 404);
        const q = url.searchParams;
        if (m[1] === "graph") return reply(res, 200, await r.graph({ skip: q.get("skip") ?? 0, limit: q.get("limit") ?? 200, ref: q.get("ref") || null, layout: q.get("layout") === "1" })), true;
        if (m[1] === "tree") {
          if (q.get("log") != null) return reply(res, 200, await r.pathLog(q.get("log"))), true;
          const t = await r.tree({ docs: q.get("docs") === "1" });
          return sendJsonTagged(req, res, wireTree(t)), true;
        }
        if (m[1] === "file") return reply(res, 200, await r.docFile(q.get("path") ?? "")), true;
        if (m[1] === "branches") return reply(res, 200, await r.branches()), true;
        if (m[1] === "avatars") return reply(res, 200, { avatars: await avatars.resolve(pid, await r.authors((q.get("shas") ?? "").split(",").slice(0, 300))) }), true;
        if (m[1] === "changes") return reply(res, 200, await r.changes()), true;
        if (m[1] === "diff") return reply(res, 200, await r.diff(q.get("sha") ?? "", q.get("path") ?? "", q.get("oldPath"), q.get("area"))), true;
        let sha = m[2];
        try { sha = decodeURIComponent(sha); } catch { throw fail("bad-sha"); }
        return reply(res, 200, await r.commit(sha)), true;
      } catch (e) {
        const code = KNOWN.has(e.code) ? e.code : "git-failed";
        return reply(res, e.status || 500, { error: code, message: ts(`git.err.${code}`) }), true;
      }
    },
  };
}
