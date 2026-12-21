// LD Code (/p/:p/code): the project folder (repoPath) as an editor sees it. EVERY route is local-only (the Settings guard: loopback
// socket, no proxy header, a loopback Host), like the agent transcript: the folder holds secrets (.env, keys) that a remote browser
// must not list or read, even with the access token (403 { error: "local-only" }). The one write (save) also needs the same Origin
// and the Settings CSRF token, and never runs anything.
//   GET  /api/p/:p/code/tree?dir=<rel>[&ignored=1]  one folder, lazily: [{ name, kind: dir|file|link, size, mtime, git, ignored,
//                                                     changed, gone }], .git hidden, .gitignore'd entries hidden unless ignored=1,
//                                                     capped at MAX_ENTRIES (`more`: how many were left out)
//   GET  /api/p/:p/code/files                         every file name for quick open (git ls-files: tracked + untracked, not ignored;
//                                                     a capped walk when the folder is not a git repository)
//   GET  /api/p/:p/code/file?path=<rel>               { path, content, sha, mtime, size, eol, mixed, bom, encoding, git, canWrite }:
//                                                     UTF-8 text only (binary and other encodings refused), at most MAX_FILE bytes
//   POST /api/p/:p/code/save  { path, content, baseSha }  -> { ok, sha, mtime, size, unchanged? } | 409 { error: "conflict", sha, mtime }
// Every path is checked by logic.mjs relParts() (no "..", no ":", no `.git` part) and server/safepath.mjs (inside the real project
// folder, no symlink or junction on the way); a save only replaces an EXISTING plain file (no create, delete or rename), refuses
// when the file on disk is no longer the one the page opened (its sha-256), keeps the file's line endings and BOM, and writes a
// temporary file next to it, then renames it over the old one.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { realRoot, safePath, lexists } from "../safepath.mjs";
import { git } from "../git/run.mjs";
import { MAX_ENTRIES, MAX_FILE, byName, decodeText, eolOf, isGitName, markersOf, parseStatus, refuse, relParts, sha256, toDisk } from "./logic.mjs";

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_BODY = 8 << 20; // the JSON of a 2 MB text can be bigger than 2 MB (escapes)
const MAX_LIST = 50000; // file names for quick open
const WALK_DIRS = 5000; // folders a non-git walk visits at most
const SKIP_WALK = new Set(["node_modules", ".next", "dist", "build", "out", "target", "vendor", ".venv", "__pycache__"]);
const LIST_TTL = 5000;

/** The repository facts of a project folder, cached per folder: is it in git, and its place inside the repository. */
async function gitInfo(root) {
  const r = await git(root, ["rev-parse", "--show-prefix"], { timeout: 8000 });
  return r.code === 0 ? { git: true, prefix: r.out.trim() } : { git: false, prefix: "" };
}

/** The checked absolute path of a relative path under the real root; also refuses a real path that ends up inside `.git`. */
function checked(root, parts) {
  const full = safePath(root, parts);
  if (lexists(full)) {
    const real = fs.realpathSync.native(full);
    if (path.relative(root, real).split(path.sep).some(isGitName)) throw refuse("git-dir", 403);
  }
  return full;
}

/** Read a plain file without following a link: { buf, st } or a refusal (missing, not a file, too big). */
async function readChecked(full) {
  const st0 = await fs.promises.lstat(full).catch(() => null);
  if (!st0) throw refuse("missing", 404);
  if (st0.isSymbolicLink()) throw refuse("link", 403);
  if (!st0.isFile()) throw refuse("not-file", 400);
  if (st0.size > MAX_FILE) throw refuse("too-big", 413, { size: st0.size, max: MAX_FILE });
  const h = await fs.promises.open(full, fs.constants.O_RDONLY | NOFOLLOW).catch(() => null);
  if (!h) throw refuse("missing", 404);
  try {
    const st = await h.stat();
    if (!st.isFile()) throw refuse("not-file", 400);
    if (st.size > MAX_FILE) throw refuse("too-big", 413, { size: st.size, max: MAX_FILE });
    return { buf: await h.readFile(), st };
  } finally {
    await h.close();
  }
}

/**
 * @param {{ projectOf: (pid: string) => any, writeGuard?: (req: any) => [number, string] | null, isLocal?: (req: any) => boolean }} o
 * `isLocal`: the request comes straight from this machine (every route needs it); `writeGuard`: the Settings write guard (loopback,
 * same origin, CSRF token) on top of it for the save.
 */
export function createCode({ projectOf, writeGuard = () => [403, "writes are off"], isLocal = () => false }) {
  const infos = new Map(); // root -> { at, info }
  const lists = new Map(); // root -> { at, answer }

  function rootOf(pid) {
    const p = projectOf(pid);
    if (!p) throw refuse("unknown-project", 404);
    if (!p.repoPath) throw refuse("no-folder", 404);
    try { return realRoot(p.repoPath); } catch { throw refuse("no-folder", 404); }
  }
  async function infoOf(root) {
    const c = infos.get(root);
    if (c && Date.now() - c.at < 60000) return c.info;
    const info = await gitInfo(root);
    infos.set(root, { at: Date.now(), info });
    return info;
  }
  /** The status entries under `rel` (relative to the project folder), ignored ones included. */
  async function statusOf(root, info, rel, { ignored = true } = {}) {
    if (!info.git) return [];
    const spec = `:(literal)${rel || "."}`;
    const args = ["status", "--porcelain=v1", "-z", "--untracked-files=normal", ...(ignored ? ["--ignored=matching"] : []), "--", spec];
    const r = await git(root, args, { timeout: 15000, maxBytes: 8 << 20 });
    return r.code === 0 ? parseStatus(r.out, info.prefix) : [];
  }

  async function tree(pid, dir = "", { ignored = false } = {}) {
    const root = rootOf(pid);
    const parts = relParts(dir);
    const full = checked(root, parts);
    const st = await fs.promises.lstat(full).catch(() => null);
    if (!st) throw refuse("missing", 404);
    if (st.isSymbolicLink()) throw refuse("link", 403);
    if (!st.isDirectory()) throw refuse("not-dir", 400);
    const info = await infoOf(root);
    const rel = parts.join("/");
    const [ents, status] = await Promise.all([fs.promises.readdir(full, { withFileTypes: true }), statusOf(root, info, rel)]);
    const { self, children } = markersOf(status, rel);
    const inheritIgnored = self === "!";
    const out = [];
    for (const e of ents) {
      if (isGitName(e.name)) continue;
      const m = children.get(e.name);
      const isIgnored = inheritIgnored || !!m?.ignored;
      if (isIgnored && !ignored) continue;
      const kind = e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : e.isFile() ? "file" : null;
      if (!kind) continue;
      let size = 0, mtime = 0;
      try { const s = fs.lstatSync(path.join(full, e.name)); size = s.size; mtime = Math.round(s.mtimeMs); } catch { /* gone meanwhile */ }
      const letter = self === "?" ? "?" : m?.letter ?? null;
      out.push({ name: e.name, kind, size: kind === "file" ? size : 0, mtime, git: isIgnored ? null : letter, ignored: isIgnored, changed: kind === "dir" && !!m?.changed });
    }
    // deleted tracked files: still in git, no longer on disk (shown struck through, not openable)
    for (const [name, m] of children) if (m.gone && !out.some((x) => x.name === name)) out.push({ name, kind: "file", size: 0, mtime: 0, git: "D", ignored: false, changed: false, gone: true });
    out.sort(byName);
    return { dir: rel, git: info.git, entries: out.slice(0, MAX_ENTRIES), more: Math.max(0, out.length - MAX_ENTRIES), ignoredShown: ignored };
  }

  async function files(pid) {
    const root = rootOf(pid);
    const c = lists.get(root);
    if (c && Date.now() - c.at < LIST_TTL) return c.answer;
    const info = await infoOf(root);
    let list = [], truncated = false;
    if (info.git) {
      const r = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], { timeout: 20000, maxBytes: 16 << 20 });
      if (r.code === 0) {
        const seen = new Set();
        for (const p of r.out.split("\0")) {
          if (!p || seen.has(p) || p.split("/").some(isGitName)) continue;
          seen.add(p);
          if (list.length >= MAX_LIST) { truncated = true; break; }
          list.push(p);
        }
        truncated ||= r.truncated;
        // ls-files lists deleted tracked files too: keep the ones on disk
        list = list.filter((p) => lexists(path.join(root, ...p.split("/"))));
      }
    } else {
      const stack = [""];
      let dirs = 0;
      while (stack.length && list.length < MAX_LIST) {
        const d = stack.pop();
        if (++dirs > WALK_DIRS) { truncated = true; break; }
        let ents = [];
        try { ents = fs.readdirSync(path.join(root, ...(d ? d.split("/") : [])), { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          if (isGitName(e.name)) continue;
          const p = d ? `${d}/${e.name}` : e.name;
          if (e.isDirectory() && !e.isSymbolicLink()) { if (!SKIP_WALK.has(e.name)) stack.push(p); } else if (e.isFile()) list.push(p);
        }
      }
      if (list.length >= MAX_LIST) truncated = true;
    }
    list.sort();
    const answer = { files: list, truncated };
    lists.set(root, { at: Date.now(), answer });
    return answer;
  }

  async function file(pid, rel, req = null) {
    const root = rootOf(pid);
    const parts = relParts(rel);
    if (!parts.length) throw refuse("bad-path");
    const full = checked(root, parts);
    const { buf, st } = await readChecked(full);
    const d = decodeText(buf);
    if (!d.ok) throw refuse(d.code, 415);
    const info = await infoOf(root);
    const status = info.git ? await statusOf(root, info, parts.join("/")) : [];
    const me = parts.join("/");
    const own = status.find((e) => e.path === me) ?? status.find((e) => e.dir && me.startsWith(e.path + "/"));
    return {
      path: parts.join("/"),
      content: d.text,
      sha: sha256(buf),
      mtime: Math.round(st.mtimeMs),
      size: st.size,
      ...eolOf(d.text),
      bom: d.bom,
      encoding: "utf-8",
      git: own ? (own.letter === "!" ? null : own.letter) : null,
      ignored: own?.letter === "!",
      canWrite: req ? isLocal(req) : false, // always true over HTTP (the routes are local-only); kept for the page
    };
  }

  async function save(pid, body) {
    if (!body || typeof body !== "object") throw refuse("bad-request");
    const { path: rel, content, baseSha } = body;
    if (typeof content !== "string" || typeof baseSha !== "string" || !/^[0-9a-f]{64}$/.test(baseSha)) throw refuse("bad-request");
    const root = rootOf(pid);
    const parts = relParts(rel);
    if (!parts.length) throw refuse("bad-path");
    const full = checked(root, parts);
    const { buf, st } = await readChecked(full); // only an existing plain file: no new files
    const d = decodeText(buf);
    if (!d.ok) throw refuse(d.code, 415);
    const cur = sha256(buf);
    if (cur !== baseSha) throw refuse("conflict", 409, { sha: cur, mtime: Math.round(st.mtimeMs) });
    const next = toDisk(content, { eol: eolOf(d.text).eol, bom: d.bom });
    if (next.length > MAX_FILE) throw refuse("too-big", 413, { size: next.length, max: MAX_FILE });
    if (next.includes(0)) throw refuse("binary", 415);
    const sha = sha256(next);
    if (sha === cur) return { ok: true, unchanged: true, sha, mtime: Math.round(st.mtimeMs), size: buf.length };

    // a new file next to the old one (O_EXCL: never through an existing name or a link), then renamed over it
    const tmp = path.join(path.dirname(full), `.${path.basename(full)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.ldcode-tmp`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, st.mode & 0o777);
    try {
      try { fs.writeSync(fd, next); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // the last look before the swap: the file must still be the one the page saw (and still a plain file, not a link now)
      const again = await readChecked(full);
      if (sha256(again.buf) !== baseSha) throw refuse("conflict", 409, { sha: sha256(again.buf), mtime: Math.round(again.st.mtimeMs) });
      try { fs.chmodSync(tmp, st.mode & 0o7777); } catch { /* Windows: no modes */ }
      fs.renameSync(tmp, full);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      if (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES") throw refuse("busy", 423);
      throw e;
    }
    lists.delete(root);
    const now = fs.lstatSync(full);
    return { ok: true, sha, mtime: Math.round(now.mtimeMs), size: now.size };
  }

  const reply = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(refuse("too-big", 413, { max: MAX_FILE })); req.destroy(); } else parts.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8") || "null")); } catch { reject(refuse("bad-request")); } });
    req.on("error", reject);
  });

  return {
    /** For the tests: the same as the routes, without HTTP. */
    tree, files, file, save,
    /** /api/code/{tree,files,file,save}; false for any other path. */
    async handle(req, res, url, pid) {
      const route = url.pathname.slice("/api/code/".length);
      if (!url.pathname.startsWith("/api/code/") || !["tree", "files", "file", "save"].includes(route)) return false;
      try {
        if (!isLocal(req)) throw refuse("local-only", 403);
        if (route === "save") {
          if (req.method !== "POST") throw refuse("bad-request", 405);
          const refused = writeGuard(req);
          if (refused) throw refuse("not-allowed", refused[0], { reason: refused[1] });
          if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) throw refuse("bad-request", 415);
          return reply(res, 200, await save(pid, await readBody(req))), true;
        }
        if (req.method !== "GET") throw refuse("bad-request", 405);
        const q = url.searchParams;
        if (route === "tree") return reply(res, 200, await tree(pid, q.get("dir") ?? "", { ignored: q.get("ignored") === "1" })), true;
        if (route === "files") return reply(res, 200, await files(pid)), true;
        return reply(res, 200, await file(pid, q.get("path") ?? "", req)), true;
      } catch (e) {
        if (e.unsafe) return reply(res, 403, { error: "unsafe" }), true;
        if (!e.status) console.error("code", e);
        const code = typeof e.code === "string" && /^[\w-]+$/.test(e.code) && e.status ? e.code : "failed";
        return reply(res, e.status || 500, { error: code, ...(e.extra || {}) }), true;
      }
    },
  };
}
