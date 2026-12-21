// "Show terminal": find the process that runs a Claude Code session, walk up to the first process that owns a window, and ask
// the platform to bring that window forward. READ-ONLY toward processes: it lists them and focuses a window, it never kills,
// signals or writes to one. The platform parts (process list, window focus) are injected (server/focus-real.mjs), so the
// matching and the parent walk are unit-tested with fixtures (tests/focus.test.mjs).
//
// A process is { pid, ppid, name, cmd, start (ms epoch), win (a window handle or null) }; `cmd` is only filled for the
// node / claude candidates. Best effort: an agent that ended, ran in the desktop app or on a remote box simply is not found.

const MATCH_WINDOW_MS = 120e3; // a session's process starts within this of its transcript's creation
const baseName = (n) => String(n || "").replace(/\.exe$/i, "").toLowerCase();

/** A Claude Code CLI process: `claude` itself, or `node` running its cli. Electron helpers (--type=...) never are. */
export function isClaudeProcess(p) {
  const n = baseName(p.name);
  const cmd = String(p.cmd || "");
  if (/--type=/.test(cmd)) return false;
  if (n === "claude") return true;
  return (n === "node" || n === "bun") && /claude-code|[\\/]claude(?:\.(?:js|mjs|exe))?(?:["'\s]|$)|@anthropic-ai[\\/]claude/i.test(cmd);
}

const norm = (p) => String(p ?? "").replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();

/**
 * The process of a session, or null. Score: the session id on its command line (resume / session-id flags) 100; the same working
 * folder 40; started within two minutes of the transcript 40 (50 when within 20 s). Needs at least 40. A tie goes to the process
 * whose start is closest to the transcript's.
 * @param {{ sessionId: string, cwd?: string|null, startedAt?: number|null }} s
 * @param {(pid: number) => Promise<string|null>} [cwdOf] the process's working folder where the OS can tell (Linux, macOS)
 */
export async function matchSession(procs, s, cwdOf) {
  let best = null;
  for (const p of procs) {
    if (!isClaudeProcess(p)) continue;
    let score = 0;
    if (s.sessionId && String(p.cmd || "").includes(s.sessionId)) score += 100;
    if (s.cwd && cwdOf && norm(await cwdOf(p.pid).catch(() => null)) === norm(s.cwd)) score += 40;
    const gap = s.startedAt && p.start ? Math.abs(p.start - s.startedAt) : Infinity;
    if (gap <= MATCH_WINDOW_MS) score += gap <= 20e3 ? 50 : 40;
    if (score < 40) continue;
    if (!best || score > best.score || (score === best.score && gap < best.gap)) best = { proc: p, score, gap };
  }
  return best?.proc ?? null;
}

/** The first process (the one itself included) that owns a window, walking up the parent chain; null when none does. */
export function windowOwner(procs, pid) {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const seen = new Set();
  for (let p = by.get(pid), i = 0; p && !seen.has(p.pid) && i < 40; p = by.get(p.ppid), i++) {
    seen.add(p.pid);
    if (p.win) return p;
  }
  return null;
}

/**
 * Find the session's window and bring it forward.
 * @param {{ procs: () => Promise<object[]>, cwdOf?: (pid: number) => Promise<string|null>, focus: (p: object) => Promise<boolean> } | null} platform
 * @returns {Promise<{ ok: true, pid: number, window: string } | { ok: false, reason: "unsupported" | "no-process" | "no-window" | "failed" }>}
 */
export async function focusSession(platform, s) {
  if (!platform) return { ok: false, reason: "unsupported" };
  let procs;
  try { procs = await platform.procs(); } catch { return { ok: false, reason: "failed" }; }
  const hit = await matchSession(procs, s, platform.cwdOf);
  if (!hit) return { ok: false, reason: "no-process" };
  const owner = windowOwner(procs, hit.pid);
  if (!owner) return { ok: false, reason: "no-window", live: true };
  let done = false;
  try { done = await platform.focus(owner); } catch { /* reported below */ }
  return done ? { ok: true, pid: hit.pid, window: owner.name } : { ok: false, reason: "failed", live: true, app: owner.name };
}
