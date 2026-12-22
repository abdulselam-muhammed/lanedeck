// The machine-wide live data of a tab (issue #96): every agent on this PC, the machine load, the per-project counters and the
// transcript of an open agent. ONE store per tab, fed by the tab's one live channel (the project SSE with `?m=1`, opened by
// InboxContext through src/lib/inbox/live.ts; server/live/machine.mjs explains the events). Components read it through the
// hooks in ./useMachine.ts; none of them polls.
//  * Topics: every page gets the lean agent list (the notifier's fields) and the load numbers. A page that shows more subscribes:
//    "agents" (the board fields), "load" (history, processes, docker), "machine" (the overview counters), an agent's transcript.
//    Subscriptions go to the server as GET /api/live/sub (tiny), and they are named in the URL of every reconnect.
//  * Resume: a reconnect names the last patch it holds (since=<epoch>.<rev>) and the last load point (lt=), so the server sends
//    what was missed, not everything again.
//  * Fallback: only while the channel is down (8 s and more), GET /api/agents and /api/load every 10 s with If-None-Match (304 =
//    nothing new). Stops as soon as the channel is back.
import type { LoadData } from "@/components/load/LoadContext";
import type { Step } from "@/lib/transcriptSteps.mjs";
import type { SessionContext } from "../../../server/context-logic.mjs";

export type MachineAgent = {
  id: string;
  name: string;
  project: string;
  state: "run" | "wait" | "done" | "idle" | "stopped";
  asking: boolean;
  permissionTool: string | null;
  endedTurn: boolean;
  handbacks: number;
  lastAt: number;
  bornAt: number | null;
  startedAt: number;
  /** "session": a main Claude Code session (not a subagent); only those carry a `context` (server/context.mjs). */
  kind?: "session" | null;
  /** A session card made from what its subagents know: "older" (its transcript is gone or unreadable, from the server), or
   *  "unknown" (the board's one card per project for subagents whose session is not listed). No gauge. */
  placeholder?: "older" | "unknown" | null;
  context?: SessionContext | null;
  // board fields (topic "agents")
  parent?: string | null;
  /** The main session a subagent belongs to. */
  session?: string | null;
  model?: string | null;
  branch?: string | null;
  branchSource?: "meta" | "work" | "session" | "unsure" | null;
  step?: string | null;
  dir?: string | null;
  progress?: { pct: number; source: "plan" | "phase" | "none" } | null;
  /** A main session the user archived in Claude Desktop (server/desktop-sessions.mjs). */
  desktopArchived?: boolean | null;
  /** A main session deleted in Claude Desktop (its record is gone, its transcript stays). */
  desktopDeleted?: boolean | null;
  /** A main session removed from lanedeck (server/removedsessions.mjs): never shown until restored in Settings. */
  removed?: boolean | null;
};
/** `agents`: the subagents (what the notifier, the counts and the badges read); `sessions`: the main sessions, apart. */
export type AgentsData = { agents: MachineAgent[]; sessions: MachineAgent[]; projects: string[]; hidden: string[]; windowHours: number | null; level: "min" | "board" };
export type MachineInfo = { projects: { id: string; questions: number; behind: number | null }[]; github: { used: number; limit: number; owners: Record<string, { used: number; denied: number }> } };
export type TranscriptChunk = { id: string; from: number; to: number; size: number; steps: Step[] } | { id: string; reset: true };
type Topic = "agents" | "load" | "machine";

const HISTORY_MS = 30 * 60e3;
const FALLBACK_AFTER_MS = 8000;
const FALLBACK_EVERY_MS = 10000;
const DROP_AFTER_MS = 3000; // a topic left by one page and taken by the next (navigation) is never dropped and re-sent

// ---------------------------------------------------------------- state
const agents = new Map<string, MachineAgent>();
let level: "min" | "board" = "min";
let rev = 0;
let epoch: string | null = null;
let hidden: string[] = [];
let projects: string[] = [];
let windowHours: number | null = null;
let agentsData: AgentsData | null = null;
let load: LoadData | null = null;
let machine: MachineInfo | null = null;
let connected = false;
let conn: string | null = null;
let failed = false; // the fallback poll could not reach the server either
let urlTopics = new Set<string>(); // the topics named in the URL the channel was last opened with
let serverTopics = new Set<string>(); // the topics the server holds for this connection (from its URL, then every send)
const want = new Map<Topic, number>();
const dropping = new Map<Topic, ReturnType<typeof setTimeout>>();
const transcripts = new Map<string, { off: number; listeners: Set<(c: TranscriptChunk) => void> }>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function subscribe(cb: () => void) {
  subs.add(cb);
  armFallback();
  return () => { subs.delete(cb); };
}
export const getAgents = () => agentsData;
export const getLoad = () => load;
export const getMachine = () => machine;
export const isConnected = () => connected;
export const hasFailed = () => failed;

function rebuildAgents() {
  // the server sends the main sessions in the same list (kind "session"); every reader of `agents` keeps seeing subagents only
  const all = [...agents.values()].sort((a, b) => b.lastAt - a.lastAt);
  agentsData = { agents: all.filter((a) => a.kind !== "session"), sessions: all.filter((a) => a.kind === "session"), projects, hidden, windowHours, level };
}

// ---------------------------------------------------------------- the channel's URL and its events
const wanted = (t: Topic) => (want.get(t) ?? 0) > 0;
const lastPoint = () => (load?.history?.length ? load.history[load.history.length - 1][0] : 0);
/** The URL of the tab's live channel: its project's SSE + the machine topics, what it holds (resume) and what it wants. */
export function liveUrl(base: string) {
  const q = new URLSearchParams({ m: "1" });
  const board = wanted("agents");
  // patches of the level held: a board list can follow min patches (its extra fields wait for the next snapshot), not the reverse
  if (epoch && agentsData && (level === "board" || !board)) q.set("since", `${epoch}.${rev}`);
  const topics = (["agents", "load", "machine"] as Topic[]).filter(wanted);
  if (topics.length) q.set("sub", topics.join(","));
  if (wanted("load") && lastPoint()) q.set("lt", String(lastPoint()));
  const tr = [...transcripts].map(([id, s]) => `${id}@${s.off}`);
  if (tr.length) q.set("tr", tr.join(","));
  urlTopics = new Set([...topics, ...[...transcripts.keys()].map((id) => "tr:" + id)]);
  return `${base}?${q}`;
}

function onHello(d: unknown) {
  const h = d as { conn: string; epoch: string };
  conn = h.conn;
  serverTopics = new Set(urlTopics);
  sync();
}
/** Tell the server the difference between what this tab wants and what the connection has. */
function sync() {
  if (!conn) return;
  const add: string[] = [], del: string[] = [];
  for (const t of ["agents", "load", "machine"] as Topic[]) {
    if (wanted(t) && !serverTopics.has(t)) add.push(t);
    if (!wanted(t) && !dropping.has(t) && serverTopics.has(t)) del.push(t);
  }
  for (const [id, s] of transcripts) if (!serverTopics.has("tr:" + id)) add.push(`tr:${id}@${s.off}`);
  for (const t of serverTopics) if (t.startsWith("tr:") && !transcripts.has(t.slice(3))) del.push(t + "@0");
  for (const t of add) serverTopics.add(t.startsWith("tr:") ? t.split("@")[0] : t);
  for (const t of del) serverTopics.delete(t.startsWith("tr:") ? t.split("@")[0] : t);
  if (add.length || del.length) void send(add, del);
}

function onAgents(d: unknown) {
  const e = d as { snapshot?: boolean; level?: "min" | "board"; rev: number; epoch?: string; agents?: MachineAgent[]; added?: MachineAgent[]; changed?: Partial<MachineAgent>[]; removed?: string[]; hidden?: string[]; projects?: string[]; windowHours?: number | null };
  if (e.snapshot) {
    agents.clear();
    for (const a of e.agents ?? []) agents.set(a.id, a);
    level = e.level ?? "min";
    epoch = e.epoch ?? null;
    hidden = e.hidden ?? [];
    projects = e.projects ?? [];
    windowHours = e.windowHours ?? null;
  } else {
    for (const a of e.added ?? []) agents.set(a.id, a);
    for (const c of e.changed ?? []) { const was = agents.get(c.id!); if (was) agents.set(c.id!, { ...was, ...c }); }
    for (const id of e.removed ?? []) agents.delete(id);
    if (e.hidden) hidden = e.hidden;
  }
  rev = e.rev;
  failed = false;
  rebuildAgents();
  emit();
}

function onLoad(d: unknown) {
  const e = d as LoadData & { lite?: boolean; full?: boolean; append?: boolean; point?: [number, number, number, number] | null };
  const { lite, full, append, point, history, ...rest } = e;
  void lite; void full;
  let h = load?.history ?? [];
  if (history) h = append ? [...h, ...history.filter((p) => p[0] > lastPoint())] : history;
  if (point && point[0] > (h.length ? h[h.length - 1][0] : 0)) h = [...h, point];
  if (h.length && h[0][0] < h[h.length - 1][0] - HISTORY_MS) h = h.filter((p) => p[0] >= h[h.length - 1][0] - HISTORY_MS);
  load = { ...(load ?? {}), ...rest, history: h } as LoadData;
  emit();
}

function onMachine(d: unknown) { machine = d as MachineInfo; emit(); }

function onTranscript(d: unknown) {
  const c = d as TranscriptChunk;
  const s = transcripts.get(c.id);
  if (!s) return;
  if ("reset" in c) s.off = 0;
  else s.off = Math.max(s.off, c.to);
  s.listeners.forEach((f) => f(c));
}

/** The handlers InboxContext gives openLive() next to the project's own. */
export const liveHandlers = {
  "m.hello": onHello,
  "m.agents": onAgents,
  "m.load": onLoad,
  "m.machine": onMachine,
  "m.tr": onTranscript,
};

/** The channel went up or down (openLive's onStatus). */
export function setConnected(up: boolean) {
  if (up === connected) return;
  connected = up;
  if (!up) { conn = null; serverTopics = new Set(); }
  else failed = false;
  armFallback();
  emit();
}

// ---------------------------------------------------------------- topics
async function send(add: string[], del: string[]) {
  if (!conn || (!add.length && !del.length)) return;
  const q = new URLSearchParams({ c: conn });
  if (add.length) q.set("add", add.join(","));
  if (del.length) q.set("del", del.join(","));
  try { await fetch(`/api/live/sub?${q}`, { cache: "no-store" }); } catch { /* the next reconnect names its topics in its URL */ }
}

/** A page needs a topic while it is mounted. Returns the release. */
export function holdTopic(t: Topic) {
  const n = want.get(t) ?? 0;
  want.set(t, n + 1);
  const pending = dropping.get(t);
  if (pending) { clearTimeout(pending); dropping.delete(t); }
  sync();
  if (n === 0 && !connected) armFallback(true);
  return () => {
    const m = (want.get(t) ?? 1) - 1;
    want.set(t, m);
    if (m > 0) return;
    dropping.set(t, setTimeout(() => { dropping.delete(t); sync(); }, DROP_AFTER_MS));
  };
}

/** Follow an agent's transcript from byte `off` (the page fetched what is before). Returns the stop. */
export function followTranscript(id: string, off: number, fn: (c: TranscriptChunk) => void) {
  let s = transcripts.get(id);
  if (!s) {
    s = { off, listeners: new Set() };
    transcripts.set(id, s);
    sync();
  } else if (off < s.off) {
    s.off = off; // a second view that holds less: the server goes back to its offset (the steps are merged by key)
    if (conn) void send([`tr:${id}@${off}`], []);
  }
  s.listeners.add(fn);
  return () => {
    const x = transcripts.get(id);
    if (!x) return;
    x.listeners.delete(fn);
    if (x.listeners.size) return;
    transcripts.delete(id);
    sync();
  };
}

// ---------------------------------------------------------------- fallback poll (channel down only)
let fbTimer: ReturnType<typeof setTimeout> | null = null;
const etags = new Map<string, string>();
async function getTagged(url: string): Promise<unknown | null | "same"> {
  const head: Record<string, string> = {};
  const tag = etags.get(url);
  if (tag) head["if-none-match"] = tag;
  const r = await fetch(url, { cache: "no-store", headers: head });
  if (r.status === 304) return "same";
  if (!r.ok) return null;
  const t = r.headers.get("etag");
  if (t) etags.set(url, t);
  return r.json();
}
async function pollOnce() {
  if (typeof document !== "undefined" && document.hidden) return;
  try {
    const a = await getTagged("/api/agents");
    if (a && a !== "same") {
      const j = a as { agents: MachineAgent[]; hidden?: string[]; projects?: string[]; windowHours?: number | null };
      agents.clear();
      for (const x of j.agents) agents.set(x.id, x);
      level = "board"; epoch = null; rev = 0; // a polled list cannot be resumed: the channel sends a snapshot when it is back
      hidden = j.hidden ?? []; projects = j.projects ?? []; windowHours = j.windowHours ?? null;
      rebuildAgents();
    }
    const l = await getTagged("/api/load");
    if (l && l !== "same") load = l as LoadData;
    if (wanted("machine")) {
      const m = await getTagged("/api/machine");
      if (m && m !== "same") machine = m as MachineInfo;
    }
    failed = false;
  } catch { failed = true; }
  emit();
}
/** Start (or stop) the fallback poll: it runs only while the channel has been down for a while and a page listens. */
function armFallback(now = false) {
  if (connected || !subs.size) { if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; } return; }
  if (fbTimer && !now) return;
  if (fbTimer) clearTimeout(fbTimer);
  const loop = async () => {
    fbTimer = null;
    if (connected || !subs.size) return;
    await pollOnce();
    if (!connected && subs.size) fbTimer = setTimeout(loop, FALLBACK_EVERY_MS);
  };
  // nothing at all yet (the page just opened, the channel is slow to start): the first read sooner
  fbTimer = setTimeout(loop, now && !agentsData ? 4000 : FALLBACK_AFTER_MS);
}
