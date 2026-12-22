// The agents board's states: a pure mapping from what the server knows about an agent (state, asking, ...) to the five
// board columns, plus the small helpers the board and its notifier share. No React, no DOM: unit-tested in tests/board.test.mjs.
//   needs    the agent asked the human a question, or sits on a permission prompt
//   working  running, or waiting for a subagent of its own
//   prompt   its turn ended with nothing asked and nothing handed back: the session waits for your next prompt (also an idle one)
//   done     handed its report back, or was stopped
export const BOARD_STATES = ["needs", "working", "prompt", "done"];
/** A pending edit/write older than this is a permission prompt, not a tool that is still running. */
export const PERMISSION_AFTER_MS = 15e3;

/**
 * @param {{ state?: string, asking?: boolean, permissionTool?: string | null, endedTurn?: boolean, handbacks?: number, lastAt?: number }} a
 * @param {number} [now]
 * @returns {"needs" | "working" | "prompt" | "done"}
 */
export function boardState(a, now = Date.now()) {
  if (a.state === "done" || a.state === "stopped") {
    // Ended its turn on its own, never handed anything back: the session is only waiting for a prompt.
    return a.state === "done" && a.endedTurn && !a.handbacks ? "prompt" : "done";
  }
  if (a.asking) return "needs";
  if (a.permissionTool && now - (a.lastAt ?? now) >= PERMISSION_AFTER_MS) return "needs";
  if (a.state === "idle") return "prompt";
  return "working";
}

/** "3m", "1h 05m", "2d 4h": a short span, never negative. */
export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** How long the agent worked: its first start (bornAt, else startedAt) to its last write (a running one: to now). */
export const workedMs = (a, state, now = Date.now()) => Math.max(0, (state === "working" || state === "needs" ? now : a.lastAt) - (a.bornAt || a.startedAt));

/** Transitions worth a toast: an agent that was seen in another state and now is done / needs you. Never on first sight, once per agent+state. */
export function transitions(prev, agents, now = Date.now()) {
  const next = new Map();
  const fire = [];
  for (const a of agents) {
    const s = boardState(a, now);
    next.set(a.id, s);
    const was = prev?.get(a.id);
    if (prev && was !== undefined && was !== s && (s === "done" || s === "needs")) fire.push({ agent: a, state: s });
  }
  return { next, fire };
}

const RANK = { needs: 0, working: 1, prompt: 2, done: 3 };
/** How many top-level subagent nodes a family shows before "+N more". */
export const FAMILY_LIMIT = 16;
/** How many node columns one row of the org chart holds before the next row starts. */
export const ROW_CAP = 6;

/**
 * The board's families: each main session with the subagents it started (their `session`), grouped by project. Every
 * subagent is drawn in a family: the server lists the session of each one on the board (a placeholder "older" session when
 * its transcript is gone), and the subagents whose session is still not listed (hidden, or unknown) go under one
 * placeholder "unknown" session per project (id `unknown:<project>`, never matched by the words on its own). The board
 * filters here too, so a session never shows without a reason:
 *   - a subagent shows when its state passes the chip and the words match it or its session (searching a session's title
 *     shows its whole family);
 *   - a session shows when one of its subagents shows, or when it matches the chip and the words itself.
 * Order: inside a family, needs you, working, waiting, done, then the newest start first (stable while they run); families
 * with an agent that needs you, then one that works, then the most recent activity; projects with something that needs you
 * first, then the most recent activity. Pure: the words test is the caller's (`match`).
 * @template {{ id: string, project: string, session?: string | null, lastAt: number, startedAt: number, bornAt?: number | null }} A
 * @param {A[]} sessions
 * @param {A[]} agents
 * @param {{ now?: number, chip?: "all" | "needs" | "working" | "prompt" | "done", match?: (a: A) => boolean }} [opts]
 */
export function boardFamilies(sessions, agents, { now = Date.now(), chip = "all", match = () => true } = {}) {
  const passes = (s) => chip === "all" || s === chip;
  const byId = new Map(sessions.map((a) => [a.id, { a, s: boardState(a, now), hit: false, kids: [], total: 0 }]));
  const unknown = new Map(); // project -> its placeholder family
  const unknownOf = (a) => {
    let f = unknown.get(a.project);
    if (!f) unknown.set(a.project, (f = { a: { id: `unknown:${a.project}`, kind: "session", placeholder: "unknown", project: a.project, name: "", state: "idle", lastAt: a.lastAt, startedAt: a.lastAt, bornAt: null, context: null }, s: "prompt", hit: false, kids: [], total: 0 }));
    f.a.lastAt = Math.max(f.a.lastAt, a.lastAt);
    f.a.startedAt = Math.min(f.a.startedAt, a.bornAt || a.startedAt || a.lastAt);
    return f;
  };
  for (const a of agents) {
    const s = boardState(a, now);
    const listed = a.session ? byId.get(a.session) : undefined;
    const fam = listed ?? unknownOf(a);
    fam.total++;
    if (passes(s) && (match(a) || (listed && match(fam.a)))) fam.kids.push({ a, s });
  }
  const born = (a) => a.bornAt || a.startedAt;
  const kidOrder = (x, y) => RANK[x.s] - RANK[y.s] || born(y.a) - born(x.a);
  const last = (f) => Math.max(f.a.lastAt, ...f.kids.map((k) => k.a.lastAt));
  const heat = (f) => (f.kids.some((k) => k.s === "needs") ? 0 : f.kids.some((k) => k.s === "working") ? 1 : 2);
  const groups = new Map(); // project -> { families }
  const group = (p) => groups.get(p) ?? groups.set(p, { project: p, families: [] }).get(p);
  // a placeholder session shows only for its subagents, never on its own
  for (const f of byId.values()) f.hit = !f.a.placeholder && passes(f.s) && match(f.a);
  for (const f of [...byId.values(), ...unknown.values()]) {
    if (!f.kids.length && !f.hit) continue;
    f.kids.sort(kidOrder);
    group(f.a.project).families.push(f);
  }
  const out = [...groups.values()];
  for (const g of out) g.families.sort((x, y) => heat(x) - heat(y) || last(y) - last(x));
  // a placeholder's own state is not a reason: only its subagents count
  const rowsOf = (g) => g.families.flatMap((f) => [...(f.a.placeholder ? [] : [{ a: f.a, s: f.s }]), ...f.kids]);
  const needs = (g) => Number(rowsOf(g).some((r) => r.s === "needs"));
  const recent = (g) => Math.max(...rowsOf(g).map((r) => r.a.lastAt));
  return out.sort((x, y) => needs(y) - needs(x) || recent(y) - recent(x));
}

/**
 * A family's visible subagents as a tree: each one under its parent subagent (`parent`) when that parent is visible too,
 * else at the top. Siblings keep the order given (boardFamilies already ranked them). A parent loop is never followed.
 * @template {{ a: { id: string, parent?: string | null } }} R
 * @param {R[]} kids
 * @returns {(R & { kids: any[] })[]}
 */
export function familyTree(kids) {
  const nodes = new Map(kids.map((k) => [k.a.id, { ...k, kids: [] }]));
  const loops = (n, p) => {
    for (let at = p, seen = new Set(); at; at = at.a.parent ? nodes.get(at.a.parent) : undefined) {
      if (at === n || seen.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  const tops = [];
  for (const n of nodes.values()) {
    const p = n.a.parent ? nodes.get(n.a.parent) : undefined;
    (p && !loops(n, p) ? p.kids : tops).push(n);
  }
  return tops;
}

/** How many node columns a subtree needs: one for a leaf, else its widest row of children. */
export function treeWidth(n, cap = ROW_CAP) {
  return n.kids.length ? Math.max(1, ...treeRows(n.kids, cap).map((r) => r.width)) : 1;
}

/**
 * Siblings in the org chart's rows: at most `cap` columns a row, each node taking its subtree's width (a subtree wider
 * than a row gets a row of its own). The board draws one bus a row.
 * @template {{ kids: any[] }} N
 * @param {N[]} nodes
 * @returns {{ items: { n: N, w: number }[], width: number }[]}
 */
export function treeRows(nodes, cap = ROW_CAP) {
  const rows = [];
  let row = null;
  for (const n of nodes) {
    const w = treeWidth(n, cap);
    if (!row || row.width + w > cap) rows.push((row = { items: [], width: 0 }));
    row.items.push({ n, w });
    row.width += w;
  }
  return rows;
}

/** How many nodes a list of subtrees holds. */
export const treeSize = (nodes) => nodes.reduce((s, n) => s + 1 + treeSize(n.kids), 0);
