// The main Claude Code sessions of a project folder (~/.claude/projects/<dir>/<session>.jsonl) with the size of their context,
// for the Agents board's gauge and the session-context alerts (the rules: server/context-logic.mjs).
//
// Read-only toward Claude Code's files, and cheap on the live list that is re-read every few seconds:
//   * a session's title and state come from its first 64 KB and last 256 KB, read again only when its size or mtime changed;
//   * its context comes from ONE pass over the whole file the first time, then only the bytes appended since (per file, by
//     size and mtime), read in chunks with an await between them so a 70 MB transcript never blocks the server;
//   * the compaction limit of each model is the newest automatic compaction seen in any transcript read, kept in lanedeck's
//     data folder (context-limits.json next to the config), so it survives a restart.
// Nothing of a transcript's content leaves here but the session's title (as the Telegram /sessions list already shows it).
import fs from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { configPath } from "./config.mjs";
import { feedText, newContextScan, nextAlert } from "./context-logic.mjs";
import { isSessionId, sessionInfo, sessionState, STALE_MS } from "./telegram/chat-logic.mjs";

const HEAD_BYTES = 64 << 10;
const TAIL_BYTES = 256 << 10;
const CHUNK = 4 << 20;
/** A line longer than this is dropped rather than held (a runaway line must not grow the carry forever). */
const MAX_LINE = 32 << 20;
const MODEL_RE = /^[\w.:@[\]/-]{1,100}$/;

// ---------- the observed compaction limit per model ----------
const dataDir = () => path.dirname(configPath());
export const limitsFile = () => path.join(dataDir(), "context-limits.json");
let limits = null; // { file, map: { [model]: { preTokens, at } } }
function loadLimits(file = limitsFile()) {
  if (limits && limits.file === file) return limits.map;
  const map = {};
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [m, v] of Object.entries(j?.limits ?? {})) if (MODEL_RE.test(m) && Number.isFinite(v?.preTokens) && v.preTokens > 0 && Number.isFinite(v?.at)) map[m] = { preTokens: v.preTokens, at: v.at };
  } catch { /* none yet, or unreadable: start empty */ }
  limits = { file, map };
  return map;
}
function saveLimits() {
  if (!limits) return;
  try {
    fs.mkdirSync(path.dirname(limits.file), { recursive: true });
    const tmp = `${limits.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, limits: limits.map }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, limits.file);
  } catch (e) { console.error("context limits: could not save:", e.code || e.message); }
}
/** Keep a compaction when it is the newest one seen for its model. Returns true when the limit changed. */
export function noteCompact(c) {
  if (!c || !MODEL_RE.test(String(c.model)) || !(c.preTokens > 0) || !Number.isFinite(c.at)) return false;
  const map = loadLimits();
  const was = map[c.model];
  if (was && was.at >= c.at) return false;
  map[c.model] = { preTokens: c.preTokens, at: c.at };
  saveLimits();
  return true;
}
/** The newest automatic compaction seen on this machine for a model: { preTokens, at }, or null. */
export const limitOf = (model) => loadLimits()[model] ?? null;
/** Tests: forget the in-memory copies (the next read loads the file again). */
export function resetContextCaches() { limits = null; scans.clear(); heads.clear(); }

// ---------- the context of one transcript, read incrementally ----------
const scans = new Map(); // file -> { size, mtimeMs, offset, carry, st, busy }
/**
 * The scan state of a transcript (server/context-logic.mjs newContextScan), brought up to `size`. The first call reads the
 * whole file, later ones only what was appended; a file that shrank (rewritten) is read again from the start.
 */
export async function scanContext(file, size, mtimeMs) {
  let s = scans.get(file);
  if (!s || size < s.offset) { s = { size: 0, mtimeMs: 0, offset: 0, carry: "", st: newContextScan(), busy: null }; scans.set(file, s); }
  if (s.busy) await s.busy; // one read at a time per file
  if (s.size === size && s.mtimeMs === mtimeMs) return s.st;
  s.busy = (async () => {
    let fh;
    try {
      fh = await open(file, "r");
      while (s.offset < size) {
        const len = Math.min(CHUNK, size - s.offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, s.offset);
        if (!bytesRead) break;
        s.offset += bytesRead;
        const text = s.carry + buf.toString("utf8", 0, bytesRead);
        const cut = text.lastIndexOf("\n"); // whole lines only: a half-written last line waits for the next read
        s.carry = cut >= 0 ? text.slice(cut + 1) : text;
        if (s.carry.length > MAX_LINE) s.carry = "";
        if (cut >= 0) feedText(s.st, text.slice(0, cut), noteCompact);
      }
      s.size = size; s.mtimeMs = mtimeMs;
    } catch { /* gone or unreadable: the state keeps what was read */ } finally {
      try { await fh?.close(); } catch { /* closed */ }
    }
  })();
  try { await s.busy; } finally { s.busy = null; }
  return s.st;
}

// ---------- the main sessions of a Claude Code project folder ----------
/** JSON rows of a byte range of a file; a line cut by the range is dropped. */
async function readRows(fh, start, len, size) {
  const buf = Buffer.alloc(Math.max(0, Math.min(len, size - start)));
  if (!buf.length) return [];
  const { bytesRead } = await fh.read(buf, 0, buf.length, start);
  let text = buf.toString("utf8", 0, bytesRead);
  if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  if (start + bytesRead < size) text = text.slice(0, text.lastIndexOf("\n") + 1);
  const rows = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch { /* a broken line */ } }
  return rows;
}
/**
 * When a transcript was last written to, by its own rows: the newest row `timestamp`, never later than the file's mtime (a row
 * cannot be newer than the write that holds it). null when no row has a time. The file's mtime alone is not the last activity:
 * a file that is copied, synced or touched gets a new mtime with weeks-old rows in it.
 */
export function lastRowAt(rows, mtimeMs = Infinity) {
  let at = null;
  for (const r of rows ?? []) {
    const t = typeof r?.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    if (Number.isFinite(t) && (at === null || t > at)) at = t;
  }
  return at === null ? null : Math.min(at, mtimeMs);
}

/**
 * The newest `cap` of `files` by their rows' last activity, at or after `since`. `files` carry `mtimeMs`; `read(f)` resolves to
 * an item with `lastAt` (or null). The mtime only orders the reads and ends them early: a file's rows are never newer than its
 * mtime, so once `cap` items are found, a file whose mtime is older than the cap-th newest `lastAt` cannot enter.
 */
export async function newestByRows(files, read, { cap = Infinity, since = -Infinity } = {}) {
  const sorted = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const got = [];
  for (const f of sorted) {
    if (f.mtimeMs < since) break;
    if (got.length >= cap && f.mtimeMs < got[cap - 1].lastAt) break;
    let x = null;
    try { x = await read(f); } catch { /* gone or unreadable */ }
    if (!x || !(x.lastAt >= since)) continue;
    got.push(x);
    got.sort((a, b) => b.lastAt - a.lastAt);
  }
  return got.slice(0, cap);
}

const heads = new Map(); // file -> { size, mtimeMs, title, turns, busy, lastAt }
async function sessionHead(file, size, mtimeMs) {
  const hit = heads.get(file);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit;
  let fh;
  try {
    fh = await open(file, "r");
    const head = await readRows(fh, 0, HEAD_BYTES, size);
    const tail = size > HEAD_BYTES ? await readRows(fh, Math.max(0, size - TAIL_BYTES), TAIL_BYTES, size) : head;
    const info = sessionInfo(head, size > HEAD_BYTES ? tail : []);
    // mid-turn by its rows alone; the staleness rule (a closed window) is applied against the clock by the caller
    const v = { size, mtimeMs, title: info.title, turns: info.turns, busy: sessionState(tail, mtimeMs, mtimeMs) === "busy", lastAt: lastRowAt(size > HEAD_BYTES ? tail : head, mtimeMs) };
    heads.set(file, v);
    return v;
  } catch { return null; } finally { try { await fh?.close(); } catch { /* closed */ } }
}

/**
 * The main sessions of a Claude Code project folder active within `windowMs` (by their rows' last time, not the file's mtime),
 * newest first, at most `cap`: [{ id, kind: "session", name, model, state ("run" | "idle"), lastAt, startedAt, bornAt, scan }].
 * `scan` is the context scan state (the caller turns it into `context` once it knows whether a subagent of the session still
 * works). `include`: session ids that are listed whatever their age or rank (a session with subagents on the board always gets
 * its family); one of them older than the window has no scan (null: no gauge, and its whole transcript is not read for it).
 * An id of `include` whose transcript is missing or unreadable is left out: the caller shows a placeholder for it.
 */
export async function mainSessions(dir, { windowMs, cap = 8, now = Date.now(), include = [] } = {}) {
  let names;
  try { names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith(".jsonl") && isSessionId(e.name.slice(0, -6))).map((e) => e.name); } catch { return []; }
  const since = now - windowMs;
  const want = new Set([...include].filter(isSessionId));
  const files = (await Promise.all(names.map(async (n) => {
    const id = n.slice(0, -6);
    const file = path.join(dir, n);
    try { const st = await stat(file); return st.mtimeMs >= since || want.has(id) ? { id, file, size: st.size, mtimeMs: st.mtimeMs, birth: st.birthtimeMs } : null; } catch { return null; }
  }))).filter(Boolean);
  const read = async (f, any = false) => {
    const h = await sessionHead(f.file, f.size, f.mtimeMs);
    if (!h || (!h.turns && !any)) return null; // nothing was said in it yet
    const born = f.birth > 0 ? f.birth : f.mtimeMs;
    const lastAt = h.lastAt ?? born;
    return {
      id: f.id, kind: "session", name: h.title || f.id.slice(0, 8), model: null,
      state: h.busy && now - lastAt <= STALE_MS ? "run" : "idle",
      lastAt, startedAt: Math.min(born, lastAt), bornAt: Math.min(born, lastAt), f,
    };
  };
  const top = await newestByRows(files, (f) => read(f), { cap, since });
  const listed = new Set(top.map((s) => s.id));
  const extra = [];
  for (const f of files) if (want.has(f.id) && !listed.has(f.id)) { const s = await read(f, true); if (s) extra.push(s); }
  const out = [];
  for (const { f, ...s } of [...top, ...extra.sort((a, b) => b.lastAt - a.lastAt)]) {
    const scan = s.lastAt >= since ? await scanContext(f.file, f.size, f.mtimeMs) : null;
    out.push({ ...s, model: scan?.model ?? null, scan });
  }
  return out;
}

/**
 * Placeholder sessions for subagents whose main session is not in `listed` (its transcript is gone or unreadable): one per
 * such session id, from what its subagents know: { id, kind: "session", placeholder: "older", name (the short id), state
 * "idle", lastAt (the newest subagent's), startedAt and bornAt (the earliest subagent start), scan: null }. No gauge (no
 * scan), and the pages give it its title ("Older session"). Pure.
 */
export function placeholderSessions(listed, agents) {
  const have = new Set((listed ?? []).map((s) => s.id));
  const by = new Map();
  for (const a of agents ?? []) {
    if (!a?.session || have.has(a.session)) continue;
    const born = a.bornAt || a.startedAt || a.lastAt;
    const p = by.get(a.session);
    if (!p) by.set(a.session, { id: a.session, kind: "session", placeholder: "older", name: String(a.session).slice(0, 8), model: null, state: "idle", lastAt: a.lastAt, startedAt: born, bornAt: born, scan: null });
    else { p.lastAt = Math.max(p.lastAt, a.lastAt); p.startedAt = p.bornAt = Math.min(p.bornAt, born); }
  }
  return [...by.values()];
}

// ---------- the server's alerts (the Telegram bridge) ----------
// The pages give their own toasts, desktop notifications and the banner (src/components/agents/ContextNotifier.tsx). The
// Telegram message is sent from here, once per level per session, remembered in context-alerts.json next to the config.
export const alertsFile = () => path.join(dataDir(), "context-alerts.json");
const KEEP_MS = 14 * 864e5;
/**
 * @param {object} o
 * @param {(pid: string, session: object, level: string) => Promise<boolean> | boolean} o.send   true when it reached a chat
 * @param {() => string} [o.file]
 */
export function createContextAlerts({ send, file = alertsFile, now = Date.now }) {
  let said = null;
  const load = () => {
    if (said) return said;
    said = {};
    try { const j = JSON.parse(fs.readFileSync(file(), "utf8")); for (const [k, v] of Object.entries(j?.said ?? {})) if (isSessionId(k) && typeof v?.level === "string" && Number.isFinite(v?.at)) said[k] = { level: v.level, at: v.at }; } catch { /* none yet */ }
    return said;
  };
  const save = () => {
    try {
      for (const [k, v] of Object.entries(said)) if (now() - v.at > KEEP_MS) delete said[k];
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      const tmp = `${file()}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, said }, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, file());
    } catch (e) { console.error("context alerts: could not save:", e.code || e.message); }
  };
  const sending = new Set();
  return {
    /** Judge the sessions of one read: a new, higher level of an idle session goes to its project's chat (cold-cache notes stay in the pages). */
    async check(sessions) {
      const s = load();
      for (const x of sessions ?? []) {
        if (!x.project || x.project === "other" || sending.has(x.id)) continue;
        const a = nextAlert(x, s[x.id], now());
        if (!a?.level) continue;
        sending.add(x.id);
        try {
          if (await send(x.project, x, a.level)) { s[x.id] = { level: a.level, at: now() }; save(); }
        } catch { /* offline: tried again on the next read */ } finally { sending.delete(x.id); }
      }
    },
  };
}
