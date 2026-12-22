// Claude Desktop's own session records, read-only: which CLI sessions the user archived in Desktop (its Code tab), so the
// Agents board can hide them. Desktop keeps one JSON record per session under an app-data folder:
//   <app data>/claude-code-sessions/<uuid>/<uuid>/local_<id>.json   (Windows: %LOCALAPPDATA%\Claude-Data\<profile>\...)
// The place is undocumented and may differ by install, so a few known roots are searched (one profile level, a depth limit,
// a file cap). Of a record only `cliSessionId`, `isArchived`, `archiveSetAtMs` and `title` are kept; everything else in it
// (the conversation's metadata) is dropped right after the parse and never logged. Nothing is ever written there.
// LANEDECK_DESKTOP_SESSIONS (folders separated by the path delimiter) replaces the known roots: the demo world and the tests
// point it at a fake folder; set to "off" it turns the reader off. No record found: a no-op (nothing is hidden).
// Cached: the folders are walked again at most every TTL_MS (a request in between gets the last answer), and a file is parsed
// again only when its size or mtime changed.
//
// Deleted in Desktop: deleting a session in Desktop removes its record but leaves the CLI transcript. A main session counts as
// deleted in Desktop when a records folder was found, it has no record now, its transcript is at least DELETE_GRACE_MS old
// (Desktop writes the record of a new session a moment after the transcript appears), and either it had a record before (the
// ids ever seen with one are remembered in desktop-seen.json next to the config), or lanedeck opened it in Desktop (a "New
// session" link with how "desktop-session" in new-sessions.json: its first turn ran through `claude -p`, so its transcript
// does not say Desktop), or its transcript says it ran in Desktop (`"entrypoint":"claude-desktop"`). The last two only while
// some records were found at all. See desktopVerdict; the board and the "Continued in" chip both use it.
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath } from "./config.mjs";
import { isSessionId } from "./telegram/chat-logic.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_RE = /^local_[\w-]{1,80}\.json$/;
export const SESSIONS_DIR = "claude-code-sessions";
/** How long a walk of the folders is reused. */
export const TTL_MS = 15e3;
const MAX_DEPTH = 4; // <sessions dir>/<uuid>/<uuid>/local_<id>.json is depth 3; one more for a layout change
const MAX_FILES = 5000;
const MAX_DIRS = 20000;
const MAX_BYTES = 4 << 20; // a record is ~20-250 KB; anything far bigger is not one
const MAX_PROFILES = 32;
/** A session younger than this is never called deleted (its Desktop record may not be written yet). */
export const DELETE_GRACE_MS = 2 * 60e3;
const SEEN_KEEP_MS = 365 * 86400e3;
const HEAD_BYTES = 64 << 10;

/**
 * The fields lanedeck keeps of one record: { id, archived, archivedAt, title }, or null when it is not a session record
 * of a CLI session (no uuid `cliSessionId`). Every other key is dropped.
 * @param {string} text
 */
export function parseRecord(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const id = typeof j.cliSessionId === "string" && UUID_RE.test(j.cliSessionId) ? j.cliSessionId.toLowerCase() : null;
  if (!id) return null;
  const at = Number(j.archiveSetAtMs);
  const title = typeof j.title === "string" ? j.title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return { id, archived: j.isArchived === true, archivedAt: j.isArchived === true && Number.isFinite(at) && at > 0 ? at : null, title: title || null };
}

/** The folders Desktop is known to keep its session records in (they may not exist), for this OS. */
export function knownBases({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
    return [path.join(local, "Claude-Data"), path.join(local, "Claude"), path.join(roaming, "Claude"), path.join(roaming, "Claude-Data")];
  }
  if (platform === "darwin") {
    const sup = path.join(home, "Library", "Application Support");
    return [path.join(sup, "Claude"), path.join(sup, "Claude-Data")];
  }
  const cfg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [path.join(cfg, "Claude"), path.join(cfg, "Claude-Data")];
}

/** The override from the environment: null (not set), [] (off), or the folders named. */
export function overrideDirs(env = process.env) {
  const v = env.LANEDECK_DESKTOP_SESSIONS;
  if (v == null || v === "") return null;
  if (v.trim().toLowerCase() === "off") return [];
  return v.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}

const isDir = async (p) => { try { return (await fs.stat(p)).isDirectory(); } catch { return false; } };

/** The record folders that exist: `<base>/claude-code-sessions` and `<base>/<profile>/claude-code-sessions` of every base. */
export async function findSessionDirs(bases) {
  const out = [];
  for (const b of bases) {
    if (path.basename(b) === SESSIONS_DIR) { if (await isDir(b)) out.push(b); continue; }
    if (await isDir(path.join(b, SESSIONS_DIR))) out.push(path.join(b, SESSIONS_DIR));
    let ents = [];
    try { ents = await fs.readdir(b, { withFileTypes: true }); } catch { continue; }
    for (const e of ents.filter((x) => x.isDirectory()).slice(0, MAX_PROFILES)) {
      const d = path.join(b, e.name, SESSIONS_DIR);
      if (await isDir(d)) out.push(d);
    }
  }
  return [...new Set(out)];
}

/** Every record file under `dir`, at most `MAX_DEPTH` deep and `MAX_FILES` in all (symlinks are not followed). */
async function recordFiles(dir, files, budget) {
  const walk = async (d, depth) => {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES || budget.dirs-- <= 0) return;
    let ents = [];
    try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (files.length >= MAX_FILES) return;
      const p = path.join(d, e.name);
      if (e.isFile() && FILE_RE.test(e.name)) files.push(p);
      else if (e.isDirectory()) await walk(p, depth + 1);
    }
  };
  await walk(dir, 0);
}

/**
 * The reader. `read()` answers { found, dirs, records, byId: Map(id -> { archived, archivedAt, title }) }: from the cache while
 * it is fresh; a stale cache is answered at once and refreshed behind it; only the very first call waits for the walk.
 * @param {{ bases?: () => string[], ttlMs?: number, now?: () => number }} [o]
 */
// Under `node --test` the machine's reader looks nowhere unless LANEDECK_DESKTOP_SESSIONS says where, and remembers nothing on
// disk: a test run never reads the real Desktop data or writes next to a real config.
const UNDER_TEST = !!process.env.NODE_TEST_CONTEXT;
export function createDesktopSessions({ bases = () => overrideDirs() ?? (UNDER_TEST ? [] : knownBases()), ttlMs = TTL_MS, now = Date.now, seenFile = () => (UNDER_TEST ? null : path.join(path.dirname(configPath()), "desktop-seen.json")) } = {}) {
  /** @type {null | { at: number, value: object }} */
  let cache = null;
  let busy = null;
  const files = new Map(); // path -> { size, mtimeMs, rec }
  let seen = null; // id -> first time seen with a record (desktop-seen.json; only in memory when seenFile is null)
  function loadSeen() {
    if (seen) return seen;
    seen = new Map();
    const f = seenFile?.();
    if (f) try {
      const j = JSON.parse(fsSync.readFileSync(f, "utf8"));
      for (const [k, v] of Object.entries(j?.seen ?? {})) if (UUID_RE.test(k) && Number.isFinite(v)) seen.set(k.toLowerCase(), v);
    } catch { /* none yet */ }
    return seen;
  }
  /** Remember the ids that have a record now; the file is written only when one is new. */
  function remember(ids) {
    const s = loadSeen();
    const t = now();
    let added = false;
    for (const id of ids) if (!s.has(id)) { s.set(id, t); added = true; }
    if (!added) return;
    for (const [k, at] of s) if (t - at > SEEN_KEEP_MS && !ids.includes(k)) s.delete(k);
    const f = seenFile?.();
    if (!f) return;
    try {
      fsSync.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      fsSync.writeFileSync(tmp, JSON.stringify({ version: 1, seen: Object.fromEntries(s) }) + "\n", "utf8");
      fsSync.renameSync(tmp, f);
    } catch (e) { console.error("desktop sessions: could not note the seen ids:", e.code || e.message); }
  }

  async function scan() {
    const dirs = await findSessionDirs(bases());
    const list = [];
    const budget = { dirs: MAX_DIRS };
    for (const d of dirs) await recordFiles(d, list, budget);
    const seen = new Set(list);
    for (const p of files.keys()) if (!seen.has(p)) files.delete(p);
    const byId = new Map(); // id -> { archived, archivedAt, title, mtimeMs }
    for (const p of list) {
      let st;
      try { st = await fs.stat(p); } catch { continue; }
      let hit = files.get(p);
      if (!hit || hit.size !== st.size || hit.mtimeMs !== st.mtimeMs) {
        let rec = null;
        if (st.size <= MAX_BYTES) try { rec = parseRecord(await fs.readFile(p, "utf8")); } catch { rec = null; }
        hit = { size: st.size, mtimeMs: st.mtimeMs, rec };
        files.set(p, hit);
      }
      if (!hit.rec) continue;
      // two records of one CLI session (another profile, an old copy): the one written last wins
      const was = byId.get(hit.rec.id);
      if (!was || hit.mtimeMs > was.mtimeMs) byId.set(hit.rec.id, { archived: hit.rec.archived, archivedAt: hit.rec.archivedAt, title: hit.rec.title, mtimeMs: hit.mtimeMs });
    }
    const out = new Map([...byId].map(([id, r]) => [id, { archived: r.archived, archivedAt: r.archivedAt, title: r.title }]));
    if (out.size) remember([...out.keys()]);
    return { found: out.size > 0, dirs: dirs.length, records: out.size, byId: out, seen: new Set(loadSeen().keys()) };
  }
  function refresh() {
    busy ??= scan()
      .then((value) => { cache = { at: now(), value }; return value; })
      .catch(() => { const value = { found: false, dirs: 0, records: 0, byId: new Map(), seen: new Set() }; cache = { at: now(), value }; return value; })
      .finally(() => { busy = null; });
    return busy;
  }
  return {
    async read() {
      if (!cache) return refresh();
      if (now() - cache.at >= ttlMs) void refresh();
      return cache.value;
    },
    /** For the tests: wait for a refresh in flight. */
    settled: () => busy ?? Promise.resolve(),
    /** Forget the cache (the next read walks again). */
    reset() { cache = null; files.clear(); seen = null; },
  };
}

/** The machine's reader (one cache for the server). */
export const desktopSessions = createDesktopSessions();

/** Is this CLI session archived in Desktop (by a snapshot from read())? */
export const isArchivedIn = (snap, id) => !!(snap && typeof id === "string" && snap.byId.get(id.toLowerCase())?.archived);

/**
 * What Desktop says of one main session: "archived", "deleted" or null (nothing, or no way to know).
 * @param {{ id: string, bornAt?: number | null, startedAt?: number | null }} s
 * @param {{ snap: object | null, entry: () => string | null, now: number, opened?: Set<string> | null }} o
 *   `entry`: the transcript's entrypoint (read lazily); `opened`: the ids lanedeck opened in Desktop (openedInDesktop)
 */
export function desktopVerdict(s, { snap, entry, now, opened = null }) {
  if (!snap || !snap.dirs || typeof s?.id !== "string") return null; // no records folder found: never guess
  const id = s.id.toLowerCase();
  const rec = snap.byId.get(id);
  if (rec) return rec.archived ? "archived" : null;
  const born = Number(s.bornAt || s.startedAt) || now;
  if (now - born < DELETE_GRACE_MS) return null; // a new session: Desktop may not have written its record yet
  if (snap.seen?.has(id)) return "deleted"; // it had a record, and lost it
  if (!(snap.records > 0)) return null; // a folder with no records at all: nothing to compare with
  if (opened?.has(id)) return "deleted"; // lanedeck opened it in Desktop, and Desktop has no record of it now
  return entry() === "claude-desktop" ? "deleted" : null;
}

/**
 * The ids lanedeck opened in Desktop with "New session" (new-sessions.json entries with how "desktop-session", undone ones
 * too: they were opened all the same). Read again only when the file changed. `file` null: none (under node --test).
 */
export function createOpenedReader(file = () => (UNDER_TEST ? null : path.join(path.dirname(configPath()), "new-sessions.json"))) {
  let last = { key: "", ids: new Set() };
  return function openedInDesktop() {
    const f = file?.();
    if (!f) return new Set();
    let st;
    try { st = fsSync.statSync(f); } catch { return new Set(); }
    const key = `${f}|${st.size}|${st.mtimeMs}`;
    if (key === last.key) return last.ids;
    const ids = new Set();
    try {
      const j = JSON.parse(fsSync.readFileSync(f, "utf8"));
      for (const e of Array.isArray(j?.launches) ? j.launches : []) if (e?.how === "desktop-session" && UUID_RE.test(String(e.to ?? ""))) ids.add(String(e.to).toLowerCase());
    } catch { /* unreadable: none */ }
    last = { key, ids };
    return ids;
  };
}
/** The machine's reader of the ids lanedeck opened in Desktop. */
export const openedInDesktop = createOpenedReader();

/** The first bytes of a session's transcript (~/.claude/projects/<dir>/<id>.jsonl); "" when unreadable. */
function transcriptHead(dir, id, home = os.homedir()) {
  if (!isSessionId(id) || typeof dir !== "string" || !/^[A-Za-z0-9._-]{1,255}$/.test(dir)) return "";
  let fd;
  try {
    fd = fsSync.openSync(path.join(home, ".claude", "projects", dir, `${id}.jsonl`), "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.subarray(0, fsSync.readSync(fd, buf, 0, HEAD_BYTES, 0)).toString("utf8");
  } catch { return ""; } finally { if (fd != null) try { fsSync.closeSync(fd); } catch { /* closed */ } }
}
const ENTRY_RE = /"entrypoint"\s*:\s*"([A-Za-z0-9_.-]{1,40})"/;
const entries = new Map(); // session id -> its transcript's entrypoint (it never changes)
const entryOf = (s) => {
  if (!entries.has(s.id)) { if (entries.size > 5000) entries.clear(); entries.set(s.id, ENTRY_RE.exec(transcriptHead(s.dir, s.id))?.[1] ?? null); }
  return entries.get(s.id);
};

/**
 * The main sessions with what Desktop says of them: `desktopArchived: true` or `desktopDeleted: true` (the others unchanged).
 * @param {object[]} sessions   as the board lists them ({ id, dir, bornAt, ... })
 */
export async function markDesktop(sessions, { reader = desktopSessions, now = Date.now(), entry = entryOf, opened = openedInDesktop } = {}) {
  const snap = await reader.read().catch(() => null);
  if (!snap?.dirs) return sessions;
  const ids = opened();
  return sessions.map((s) => {
    const v = desktopVerdict(s, { snap, entry: () => entry(s), now, opened: ids });
    return v === "archived" ? { ...s, desktopArchived: true } : v === "deleted" ? { ...s, desktopDeleted: true } : s;
  });
}

/**
 * What Desktop says of a "Continued in" link's new session, by the same rule as the board: the board's own verdict when the
 * session is on it, else desktopVerdict with the link's time as the session's birth (lanedeck wrote the link right after
 * its first turn) and its `how` ("desktop-session": opened in Desktop). -> { archived, deleted }
 * @param {{ to: string | null, at?: number, how?: string | null }} link
 * @param {{ snap: object | null, onBoard?: { id: string, desktopArchived?: boolean, desktopDeleted?: boolean } | null, now: number }} o
 */
export function linkVerdict(link, { snap, onBoard = null, now }) {
  if (!link?.to) return { archived: false, deleted: false };
  if (onBoard) return { archived: onBoard.desktopArchived === true, deleted: onBoard.desktopDeleted === true };
  const v = desktopVerdict({ id: link.to, bornAt: Number(link.at) || null }, { snap, entry: () => null, now, opened: link.how === "desktop-session" ? new Set([link.to.toLowerCase()]) : null });
  return { archived: v === "archived", deleted: v === "deleted" };
}
