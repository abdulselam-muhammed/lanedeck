// The git branch an agent works on, and where we learned it. Claude Code writes `gitBranch` and `cwd` on every row, but that is the
// branch the SESSION started on. So first the agent's own tool calls (file edits, `git -C`, `cd`) say where it really worked: one cached
// `git branch --show-current` there ("work"); else the rows' gitBranch / the cwd's branch ("session"); a worktree in the meta wins ("meta").
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

/** The newest branch and cwd named by a list of transcript rows (oldest first). A detached HEAD is not a branch. */
export function branchOfRows(rows) {
  let branch = null, cwd = null;
  for (let i = rows.length - 1; i >= 0 && (!branch || !cwd); i--) {
    const r = rows[i];
    if (!branch && typeof r?.gitBranch === "string" && r.gitBranch.trim() && r.gitBranch !== "HEAD") branch = r.gitBranch.trim();
    if (!cwd && typeof r?.cwd === "string" && r.cwd) cwd = r.cwd;
  }
  return { branch, cwd };
}

const TTL_MS = 60e3;
const cache = new Map(); // cwd -> { at, value }
/** `git -C <cwd> branch --show-current`, cached for a minute per folder. null: not a repo, detached, git missing. */
export function gitBranchOf(cwd, run = execFile) {
  if (typeof cwd !== "string" || !(isAbsolute(cwd) || ABS.test(cwd))) return Promise.resolve(null); // ABS: a Windows path read on any OS
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.value);
  return new Promise((done) => {
    try {
      run("git", ["-C", cwd, "branch", "--show-current"], { windowsHide: true, timeout: 5000, maxBuffer: 1 << 16 }, (e, out) => {
        const value = e ? null : String(out).trim() || null;
        cache.set(cwd, { at: Date.now(), value });
        done(value);
      });
    } catch { done(null); }
  });
}

const ABS = /^(\/|[A-Za-z]:[\\/])/;
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const unquote = (v) => v.replace(/^(["'])(.*)\1$/, "$2");

/** `/c/Users/x` (Git Bash style) -> `C:/Users/x`; only on Windows. Relative paths are rejected (null). */
export function normalizeDir(p, win = process.platform === "win32") {
  if (typeof p !== "string") return null;
  p = unquote(p.trim());
  if (win) { const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(p); if (m) p = `${m[1].toUpperCase()}:/${m[2] ?? ""}`; }
  return ABS.test(p) ? p : null;
}

const dirOfFile = (f) => (typeof f === "string" ? f.replace(/[\\/][^\\/]*$/, "") || null : null);

/** The directory a shell command works in: its `git -C <dir>`, else a leading `cd <dir>`. */
function dirOfCommand(cmd) {
  if (typeof cmd !== "string") return null;
  const g = /\bgit\s+-C\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(cmd);
  if (g) return g[1];
  const c = /^\s*cd\s+(?:\/d\s+)?("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(cmd);
  return c ? c[1] : null;
}

/** The newest absolute directory the agent's own tool calls point at (file edits, `git -C`, `cd`), or null. */
export function workDirOfRows(rows, win) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const content = rows[i]?.message?.content;
    if (rows[i]?.type !== "assistant" || !Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const b = content[j];
      if (b?.type !== "tool_use") continue;
      const raw = FILE_TOOLS.has(b.name) ? dirOfFile(b.input?.file_path ?? b.input?.notebook_path) : SHELL_TOOLS.has(b.name) ? dirOfCommand(b.input?.command) : null;
      const dir = normalizeDir(raw, win);
      if (dir) return dir;
    }
  }
  return null;
}

/**
 * The agent's branch and where it came from: the worktree branch of its meta ("meta"); the branch of the folder its own
 * tool calls worked in ("work"); else what the session's rows say ("session", the branch the session started on).
 */
export async function agentBranch(meta, rows, run, win) {
  if (typeof meta?.worktreeBranch === "string" && meta.worktreeBranch) return { branch: meta.worktreeBranch, source: "meta" };
  const { branch, cwd } = branchOfRows(rows);
  const dir = workDirOfRows(rows, win);
  if (dir && dir !== cwd) {
    const worked = await gitBranchOf(dir, run);
    if (worked) return { branch: worked, source: "work" };
  }
  return { branch: branch ?? (cwd ? await gitBranchOf(cwd, run) : null), source: "session" };
}

export const _clearBranchCache = () => cache.clear();
