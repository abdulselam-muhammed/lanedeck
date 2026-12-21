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
