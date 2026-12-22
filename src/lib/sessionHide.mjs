// Which main sessions the Agents board leaves off, and why: archived or deleted in Claude Desktop (the server's `desktopArchived`
// and `desktopDeleted`, from server/desktop-sessions.mjs; only while Settings -> "Hide sessions archived in Claude Desktop" is
// on), or hidden in lanedeck
// (the hidden list in lanedeck's data folder, server/hiddenagents.mjs). A session that is off takes its subagents with it, so
// they never fall to a strip of their own. "Show archived (N)" puts them all back, marked. Pure: tested in tests/sessionhide.test.mjs.

/**
 * @template {{ id: string, session?: string | null, desktopArchived?: boolean | null, desktopDeleted?: boolean | null }} A
 * @param {A[]} sessions
 * @param {A[]} agents
 * @param {{ hidden: Set<string>, hideArchived?: boolean, show?: boolean }} o
 * @returns {{ sessions: A[], agents: A[], count: number, marks: Map<string, { archived: boolean, deleted: boolean, hidden: boolean }> }}
 *   `count`: the sessions left off (what the toggle says); `marks`: every archived, deleted or hidden session, for its badge
 *   and menu
 */
export function boardVisible(sessions, agents, { hidden, hideArchived = true, show = false }) {
  const marks = new Map();
  const off = new Set();
  for (const s of sessions) {
    const archived = s.desktopArchived === true;
    const deleted = !archived && s.desktopDeleted === true;
    const hid = hidden.has(s.id);
    if (!archived && !deleted && !hid) continue;
    marks.set(s.id, { archived, deleted, hidden: hid });
    if (hid || hideArchived) off.add(s.id);
  }
  // a subagent hidden on its own (the table's Hide) stays hidden; one that is off only because of its session comes back with it
  const kids = agents.filter((a) => (a.session && off.has(a.session) ? show : !hidden.has(a.id)));
  return { sessions: show ? sessions : sessions.filter((s) => !off.has(s.id)), agents: kids, count: off.size, marks };
}

/**
 * The agents reply without the sessions removed from lanedeck (the server's `removed`, server/removedsessions.mjs, or `gone`:
 * removed on this page a moment ago) and without their subagents: the board and the table never show them.
 * @template {{ id: string, session?: string | null, removed?: boolean | null }} A
 * @param {A[]} sessions
 * @param {A[]} agents
 * @param {Set<string>} [gone]
 */
export function withoutRemoved(sessions, agents, gone = new Set()) {
  const out = new Set(sessions.filter((s) => s.removed === true || gone.has(s.id)).map((s) => s.id));
  if (!out.size) return { sessions, agents };
  return { sessions: sessions.filter((s) => !out.has(s.id)), agents: agents.filter((a) => !(a.session && out.has(a.session))) };
}

/** The ids "Hide this session" hides (and its undo shows again): the session and every subagent it started. */
export const familyIds = (sid, agents) => [sid, ...agents.filter((a) => a.session === sid).map((a) => a.id)];
