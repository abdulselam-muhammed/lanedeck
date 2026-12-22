// The machine-wide live topics (issue #96): every agent on this PC, the machine load, the per-project counters and an open
// agent's transcript, pushed to the pages instead of polled.
//
// Transport: the tab's ONE live channel, the project page's SSE (GET /api/p/<id>/events). A page opts in with `?m=1`, and
// these topics ride the same connection. Why not a second EventSource: the server speaks HTTP/1.1, where a browser keeps at
// most 6 connections per host for ALL its tabs; two long-lived streams per tab would freeze every request from the third tab
// on. Why not a WebSocket: the project pages already have SSE with reconnect, resume and a watchdog (src/lib/inbox/live.ts),
// and these topics are server -> page only. The few page -> server messages (subscribe to a topic, unsubscribe) are tiny
// GET /api/live/sub calls that name the connection by the random id the server gave it (`m.hello`).
//
// Events (all JSON):
//   m.hello    { conn, epoch }                         first, on every (re)connect
//   m.agents   { snapshot: true, level, rev, epoch, agents, hidden, projects, windowHours }   the whole lean list (the main
//              sessions too, as entries of kind "session" with their `context`)
//              { rev, added: [agent], changed: [{ id, ...changed fields }], removed: [id], hidden? }   only what changed
//   m.load     { lite: true, ready, current, thresholds, alert, machines, kernel }   every sample (~5 s), every page
//              { full: true, ...GET /api/load, history }   the Load page: once, then { full: true, ...fields, point } per sample
//   m.machine  { projects, github }                     the overview counters, when they change (topic `machine`)
//   m.tr       { id, from, to, size, steps } | { id, reset: true }   an open agent's appended transcript (topic `tr:<id>@<offset>`)
//
// Levels of the agent list: every page gets the `min` fields (what the notifier, the status bar and the sidebar badge read);
// a page that shows the board or the table subscribes to `agents` and gets the `board` fields. Heavy detail (recent tool
// calls, the plan's items, commits) never rides the list: GET /api/agents/:id answers it when an agent's page is open.
// Patches carry only the fields that changed, keyed by agent id, and only when an agent's signature (its lean JSON) changed.
// Resume: a reconnect names `since=<epoch>.<rev>`; when the server still holds the patches after it, they are replayed instead
// of a new snapshot (a page that switches project keeps its list without a reload).
import { randomBytes } from "node:crypto";
import { readChunk } from "../transcript.mjs";
import { statSync } from "node:fs";

/** What every page reads of an agent: the notifier's board state and toast, the running count; of a main session (kind
 *  "session") also its context, for the session-context alerts and the banner every page shows. */
export const MIN_FIELDS = ["id", "name", "project", "state", "asking", "permissionTool", "endedTurn", "handbacks", "lastAt", "bornAt", "startedAt", "kind", "context"];
/** What the Agents board, its table and the overview add (`session`: the main session a subagent belongs to; `placeholder`:
 *  "older" on a session card made from its subagents, its transcript being gone). */
export const BOARD_FIELDS = [...MIN_FIELDS, "parent", "session", "model", "branch", "branchSource", "step", "dir", "progress", "placeholder"];

// a main session archived or deleted in Claude Desktop (server/desktop-sessions.mjs): the board hides it, "Show archived" shows
// it; `removed`: removed from lanedeck (server/removedsessions.mjs), left out of the board and the table
BOARD_FIELDS.push("desktopArchived", "desktopDeleted", "removed");
/** One agent as the list sends it: only `fields`, normalised (no undefined, so a cleared field is sent as null). */
export function leanAgent(a, fields = BOARD_FIELDS) {
  const out = {};
  for (const k of fields) {
    if (k === "progress") out.progress = a.progress && a.progress.source !== "none" ? { pct: a.progress.pct, source: a.progress.source } : null;
    else if (k === "asking" || k === "endedTurn") out[k] = !!a[k];
    else if (k === "handbacks") out[k] = a[k] ?? 0;
    else if (k === "session") out[k] = a.kind === "session" ? null : a.session ?? null;
    else out[k] = a[k] ?? null;
  }
  return out;
}

/** Project a patch item ({ id, ...fields }) to a level; null when nothing of that level changed. */
export function projectItem(item, fields) {
  const out = { id: item.id };
  let n = 0;
  for (const k of fields) if (k !== "id" && k in item) { out[k] = item[k]; n++; }
  return n ? out : null;
}

/**
 * The difference between what the pages have (`prev`: id -> { sig, lean }) and the new list. Returns the patch and the new map.
 * An agent's signature is its lean JSON: unchanged agents cost one string compare.
 */
export function diffAgents(prev, list) {
  const next = new Map();
  const added = [], changed = [], removed = [];
  for (const a of list) {
    const lean = leanAgent(a);
    const sig = JSON.stringify(lean);
    next.set(lean.id, { sig, lean });
    const old = prev.get(lean.id);
    if (!old) { added.push(lean); continue; }
    if (old.sig === sig) continue;
    const item = { id: lean.id };
    for (const k of BOARD_FIELDS) if (JSON.stringify(old.lean[k]) !== JSON.stringify(lean[k])) item[k] = lean[k];
    changed.push(item);
  }
  for (const id of prev.keys()) if (!next.has(id)) removed.push(id);
  return { added, changed, removed, next };
}

const levelFields = (level) => (level === "board" ? BOARD_FIELDS : MIN_FIELDS);
/** A logged patch as one level sees it; null when that level has nothing in it. */
export function patchFor(p, level) {
  const f = levelFields(level);
  const added = p.added.map((a) => projectItem(a, f));
  const changed = p.changed.map((c) => projectItem(c, f)).filter(Boolean);
  if (!added.length && !changed.length && !p.removed.length && !p.hidden) return null;
  return { rev: p.rev, added, changed, removed: p.removed, ...(p.hidden ? { hidden: p.hidden } : {}) };
}

/** What every page reads of the load (the status bar, the banner, the overview, Settings' paged-pool hint). */
const loadLite = (a) => ({ lite: true, ready: !!a.ready, current: a.current ?? null, thresholds: a.thresholds, alert: a.alert ?? null, machines: a.machines ?? [], kernel: a.kernel ? { pagedMB: a.kernel.pagedMB } : null });
/** `next` without the fields whose JSON equals `last`'s (`last` is updated); `keep`: fields always sent. */
function changedOnly(next, last, keep = []) {
  const out = {};
  for (const [k, v] of Object.entries(next)) {
    const j = JSON.stringify(v);
    if (keep.includes(k) || last.get(k) !== j) out[k] = v;
    last.set(k, j);
  }
  return out;
}
const TR_ID = /^[\w-]{1,80}$/;
const TOPIC = /^(agents|load|machine|tr:[\w-]{1,80}@\d{1,15})$/;

/**
 * @param {object} o
 * @param {() => Promise<{ agents: object[], hidden: string[], projects: string[], windowHours: number }>} o.agents  the machine-wide list (full agents)
 * @param {() => object} [o.load]          GET /api/load's answer
 * @param {() => object} [o.machine]       { projects, github } for the overview
 * @param {(id: string) => Promise<string | null>} [o.transcriptFile]   the agent's transcript file, or null
 * @param {(req: import("node:http").IncomingMessage) => boolean} [o.isLocal]   transcripts are local-only (like their GET)
 * @param {number} [o.everyMs]             how often the agents are read while a page is connected
 */
export function createMachineLive({ agents, load = () => null, machine = () => null, transcriptFile = async () => null, isLocal = () => false, everyMs = 4000, trEveryMs = 1000, keepPatches = 300 } = {}) {
  const epoch = randomBytes(6).toString("hex");
  const conns = new Map(); // conn id -> { res, local, level, subs: Set, tr: Map(id -> { file, off }) }
  let current = new Map(); // id -> { sig, lean }
  let meta = null; // { hidden, projects, windowHours } as last sent
  let rev = 0;
  let log = []; // [{ rev, added, changed, removed, hidden? }]
  let primed = false;
  let lastMachine = "";
  const lastLite = new Map(), lastFull = new Map(); // field -> JSON of the last load sample sent (lite / full)
  let timer = null, trTimer = null, busy = null;

  const write = (res, type, data, id) => { try { res.write(`event: ${type}\n${id ? `id: ${id}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`); } catch { /* the close handler cleans up */ } };
  const snapshotOf = (level) => ({ snapshot: true, level, rev, epoch, agents: [...current.values()].map((x) => (level === "board" ? x.lean : projectItem(x.lean, MIN_FIELDS) ?? { id: x.lean.id })), hidden: meta?.hidden ?? [], projects: meta?.projects ?? [], windowHours: meta?.windowHours ?? null });

  /** Read the list, diff it, send what changed. Never overlaps itself. */
  function tick() {
    busy ??= (async () => {
      try { await readAgents(); } catch (e) { console.error("machine live", e.message); }
      try { sendMachine(false); } catch (e) { console.error("machine live counters", e.message); }
    })().finally(() => { busy = null; });
    return busy;
  }
  async function readAgents() {
    const all = await agents();
    // the main sessions ride the same list (kind "session"): one diff, one patch log; the page splits them (src/lib/live/machine.ts)
    const d = diffAgents(current, [...all.agents, ...(all.sessions ?? [])]);
    const hidden = [...(all.hidden ?? [])].sort();
    const m = { hidden, projects: all.projects ?? [], windowHours: all.windowHours ?? null };
    const metaChanged = meta && (JSON.stringify(meta.projects) !== JSON.stringify(m.projects) || meta.windowHours !== m.windowHours);
    const hiddenChanged = meta && JSON.stringify(meta.hidden) !== JSON.stringify(hidden);
    current = d.next;
    if (!primed || metaChanged) {
      // first read, or the configured projects changed: everyone gets a new list
      meta = m; primed = true; rev++; log = [];
      for (const c of conns.values()) write(c.res, "m.agents", snapshotOf(c.level), `${epoch}.${rev}`);
      return;
    }
    meta = m;
    if (!d.added.length && !d.changed.length && !d.removed.length && !hiddenChanged) return;
    rev++;
    const p = { rev, added: d.added, changed: d.changed, removed: d.removed, ...(hiddenChanged ? { hidden } : {}) };
    log.push(p);
    if (log.length > keepPatches) log = log.slice(-keepPatches);
    // a level with nothing in this patch gets nothing (its rev catches up on the next patch it sees, or on resume)
    const per = { min: undefined, board: undefined };
    for (const c of conns.values()) {
      if (per[c.level] === undefined) { const x = patchFor(p, c.level); per[c.level] = x ? JSON.stringify(x) : null; }
      if (per[c.level]) write(c.res, "m.agents", per[c.level], `${epoch}.${rev}`);
    }
  }
  function sendMachine(force, only = null) {
    const want = [...conns.values()].filter((c) => c.subs.has("machine") && (!only || c === only));
    if (!want.length) return;
    const t = JSON.stringify(machine());
    if (!force && t === lastMachine) return;
    lastMachine = t;
    for (const c of want) write(c.res, "m.machine", t);
  }
  const ensureTimers = () => {
    if (conns.size && !timer) { timer = setInterval(tick, everyMs); timer.unref?.(); }
    if (!conns.size && timer) { clearInterval(timer); timer = null; }
    const anyTr = [...conns.values()].some((c) => c.tr.size);
    if (anyTr && !trTimer) { trTimer = setInterval(trTick, trEveryMs); trTimer.unref?.(); }
    if (!anyTr && trTimer) { clearInterval(trTimer); trTimer = null; }
  };

  /** Appended transcript rows of the open agents (a stat per open agent per second; read only when the file grew). */
  function trTick() {
    for (const c of conns.values()) {
      for (const [id, s] of c.tr) {
        let size;
        try { size = statSync(s.file).size; } catch { continue; }
        if (size === s.off) continue;
        if (size < s.off) { c.tr.delete(id); write(c.res, "m.tr", { id, reset: true }); continue; }
        try {
          const ch = readChunk(s.file, { after: s.off });
          if (ch.to === s.off) continue; // a half-written line: next time
          s.off = ch.to;
          write(c.res, "m.tr", { id, ...ch });
        } catch { /* gone: the page's GET says so */ }
      }
    }
    ensureTimers();
  }

  /** Add or drop topics of a connection; `topics` as "agents", "load", "machine", "tr:<id>@<offset>". */
  async function subscribe(c, add = [], del = []) {
    for (const t of del) {
      if (t.startsWith("tr:")) c.tr.delete(t.slice(3).split("@")[0]);
      else c.subs.delete(t);
      if (t === "agents") c.level = "min";
    }
    for (const t of add) {
      if (!TOPIC.test(t)) continue;
      if (t.startsWith("tr:")) {
        if (!c.local) continue;
        const [id, off] = t.slice(3).split("@");
        if (!TR_ID.test(id)) continue;
        const file = await transcriptFile(id);
        if (!file) continue;
        const have = c.tr.get(id);
        c.tr.set(id, { file, off: have ? Math.min(have.off, Number(off)) : Number(off) });
        continue;
      }
      const had = c.subs.has(t);
      c.subs.add(t);
      if (t === "agents" && !had) {
        c.level = "board";
        if (primed) write(c.res, "m.agents", snapshotOf("board"), `${epoch}.${rev}`);
      }
      if (t === "load" && !had) { const a = load(); if (a) write(c.res, "m.load", { full: true, ...a }); }
      if (t === "machine" && !had) sendMachine(true, c);
    }
    ensureTimers();
  }

  /** The topics a reconnect names in its URL: sub=agents,load,... tr=<id>@<off>,... */
  const topicsOf = (q) => [...String(q.get("sub") ?? "").split(","), ...String(q.get("tr") ?? "").split(",").filter(Boolean).map((x) => "tr:" + x)].filter((t) => TOPIC.test(t));

  return {
    epoch,
    /** Count of connected pages (the tests). */
    size: () => conns.size,
    /**
     * A page's live channel opted in (`?m=1`): hello, the agents (resumed or a snapshot), the load, then its topics.
     * Returns the clean-up to run when the connection closes.
     */
    async attach(req, res, url) {
      const id = randomBytes(12).toString("base64url");
      const q = url.searchParams;
      const topics = topicsOf(q);
      const c = { res, local: !!isLocal(req), level: topics.includes("agents") ? "board" : "min", subs: new Set(), tr: new Map() };
      write(res, "m.hello", { conn: id, epoch });
      if (!primed) await tick();
      if (res.destroyed || res.writableEnded) return () => {};
      // resume: since=<epoch>.<rev> (the URL, or the browser's own Last-Event-ID on its automatic retry)
      const since = [String(q.get("since") ?? ""), String(req.headers["last-event-id"] ?? "")]
        .map((s) => /^([0-9a-f]{12})\.(\d{1,12})$/.exec(s)).filter((m) => m && m[1] === epoch).map((m) => Number(m[2]));
      const from = since.length ? Math.max(...since) : null;
      const replay = from !== null && from <= rev && (from === rev || (log.length && log[0].rev <= from + 1)) ? log.filter((p) => p.rev > from) : null;
      if (replay) for (const p of replay) { const x = patchFor(p, c.level); if (x) write(res, "m.agents", x, `${epoch}.${p.rev}`); }
      else write(res, "m.agents", snapshotOf(c.level), `${epoch}.${rev}`);
      if (c.level === "board") c.subs.add("agents");
      const a = load();
      if (a) {
        const lt = Number(q.get("lt"));
        if (topics.includes("load")) {
          c.subs.add("load");
          const history = Number.isFinite(lt) && lt > 0 && Array.isArray(a.history) && a.history.length && a.history[0][0] <= lt ? { history: a.history.filter((h) => h[0] > lt), append: true } : {};
          write(res, "m.load", { full: true, ...a, ...history });
        } else write(res, "m.load", loadLite(a));
      }
      // counted from here: every later patch reaches it (the snapshot above and the next patch share one `current`)
      conns.set(id, c);
      await subscribe(c, topics.filter((t) => t !== "agents" && t !== "load"));
      return () => { conns.delete(id); ensureTimers(); };
    },
    /** GET /api/live/sub?c=<conn>&add=a,b&del=c: 204, or 404 for an unknown connection (the page reconnects with its topics). */
    async handleSub(req, res, url) {
      const c = conns.get(String(url.searchParams.get("c") ?? ""));
      if (!c) { res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end('{"error":"unknown connection"}'); return; }
      const list = (k) => String(url.searchParams.get(k) ?? "").split(",").filter(Boolean).slice(0, 20);
      // a transcript is local-only on both ends: the stream and this request
      const add = list("add").filter((t) => !t.startsWith("tr:") || isLocal(req));
      await subscribe(c, add, list("del"));
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    },
    /** A new load sample: the lite numbers to every page, the full sample to the Load page. */
    onLoad() {
      if (!conns.size) return;
      const a = load();
      if (!a) return;
      // a sample carries only the fields that moved since the last one (the page merges): the thresholds, the devices, the
      // platform notes and docker (every 30 s) are not resent every 5 s
      const lite = JSON.stringify(changedOnly(loadLite(a), lastLite, ["lite"]));
      const { history, ...rest } = a;
      const point = Array.isArray(history) && history.length ? history[history.length - 1] : null;
      const full = JSON.stringify({ full: true, ...changedOnly(rest, lastFull), point });
      for (const c of conns.values()) write(c.res, "m.load", c.subs.has("load") ? full : lite);
    },
    /** Read the agents now (the hidden list just changed). */
    poke: () => (conns.size ? tick() : Promise.resolve()),
    tick,
  };
}
