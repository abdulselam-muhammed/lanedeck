// POST /api/agents/:id/focus: bring the window that runs this agent's Claude Code session to the front (best effort).
// The agent's session id names its main transcript (~/.claude/projects/<dir>/<session>.jsonl): its creation time and its
// working folder identify the process (server/focus.mjs). Nothing is killed, signalled or written. A miss answers
// { ok:false, reason, sessionId, cwd }, and the page shows the `claude --resume` command to run in that folder instead.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { focusSession } from "./focus.mjs";
import { realFocusPlatform } from "./focus-real.mjs";

const SAFE = /^[\w-]{1,80}$/;

/** { cwd, startedAt } of a session's main transcript: the "cwd" of its first rows, the file's creation time. */
export function transcriptInfo(dir, session, root = path.join(os.homedir(), ".claude", "projects")) {
  if (!SAFE.test(dir) || !SAFE.test(session)) return { cwd: null, startedAt: null };
  const file = path.join(root, dir, `${session}.jsonl`);
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    let head = "";
    try {
      const buf = Buffer.alloc(32768);
      head = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally { fs.closeSync(fd); }
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
    let cwd = null;
    try { cwd = m ? JSON.parse(`"${m[1]}"`) : null; } catch { /* odd escape */ }
    return { cwd, startedAt: st.birthtimeMs || st.ctimeMs };
  } catch { return { cwd: null, startedAt: null }; }
}

/**
 * @param {string} id the agent id
 * @param {{ agents: () => Promise<{ agents: { id: string, session: string, dir: string }[] }>, platform?: object | null, info?: typeof transcriptInfo }} deps
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function focusAgent(id, { agents, platform = realFocusPlatform(), info = transcriptInfo }) {
  if (!SAFE.test(String(id))) return { status: 400, body: { ok: false, reason: "bad-id" } };
  const a = (await agents()).agents.find((x) => x.id === id);
  if (!a) return { status: 404, body: { ok: false, reason: "unknown-agent" } };
  const { cwd, startedAt } = info(a.dir, a.session);
  const r = await focusSession(platform, { sessionId: a.session, cwd, startedAt });
  // A session that is still running is not resumed (that would start a second copy of it); `app` names the window's program.
  return { status: 200, body: r.ok ? { ok: true, window: r.window } : { ok: false, reason: r.reason, sessionId: a.session, cwd, live: !!r.live, app: r.app ?? null } };
}
