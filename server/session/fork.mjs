// "Write the handoff automatically" (#126): ONE turn of an old main session, run in a fork of it, that writes
// .lanedeck/handoff.md. Modelled on the Telegram bot agent (server/telegram/botagent.mjs, chat.mjs): an argument array, never a
// shell; the prompt on stdin; a timeout that ends only the process tree started here; the output captured. The pure parts
// (arguments, prompt, parser, the changed-files guard, the lock) are in ./fork-logic.mjs.
//   GET  /api/p/:p/session/handoff          the project's run: { run: null | { state: "running" | "done" | "failed", ... } }
//   POST /api/p/:p/session/handoff { sid }  start it (local-only, the CSRF token) -> { ok, run } | 409 { error: "busy" | ... }
// Before the run the folder is read (git status of every file, HEAD, the two allowed files); after it, read again and compared,
// together with every file a Write / Edit tool was asked to touch. Anything but .lanedeck/handoff.md and .lanedeck/map.md is
// reported as `unexpected` and shown loudly; nothing is undone or hidden. Nothing is committed. Then the checks run again and the
// new handoff is sent back for the user to read. One run per project at a time.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWin, killTree, safeSpawn } from "../platform.mjs";
import { git } from "../git/run.mjs";
import { projectDirName } from "../telegram/chat-logic.mjs";
import { ALLOWED_FILES, FORK_TIMEOUT_MS, changedFiles, createForkParser, createRunLock, failureOf, forkArgs, forkPrompt, localStamp, skillBody, turnTokens } from "./fork-logic.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugin", "skills", "handoff", "SKILL.md");
const KEEP_MS = 60 * 60e3; // a finished run's result is kept this long for the page

/** git status of every file (untracked one by one) with a size:mtime signature, plus HEAD and the two allowed files. */
export async function snapshot(root) {
  const [st, head] = await Promise.all([
    git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"], { timeout: 20000, maxBytes: 8 << 20 }),
    git(root, ["rev-parse", "--verify", "-q", "HEAD"], { timeout: 8000 }),
  ]);
  const names = new Set(ALLOWED_FILES);
  if (st.code === 0) {
    const parts = st.out.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      if (e.length < 4) continue;
      names.add(e.slice(3));
      if (e[0] === "R" || e[0] === "C") i++; // the old name of a rename follows
    }
  }
  const files = {};
  for (const n of names) {
    try { const s = fs.lstatSync(path.join(root, n)); files[n] = `${s.size}:${Math.round(s.mtimeMs)}`; } catch { files[n] = null; }
  }
  return { head: head.code === 0 ? head.out.trim() : null, files, ok: st.code === 0 };
}

/**
 * @param {object} o
 * @param {(pid: string) => { project: object, folder: string }} o.projectFolder   throws a coded error
 * @param {(pid: string, sid: string) => Promise<object | null>} o.sessionOf
 * @param {(pid: string, sid: string) => Promise<object>} o.checks                  the checks, run again afterwards
 * @param {() => { cmd: { file: string, pre: string[] } | null, found: boolean }} o.claude
 */
export function createHandoffFork({ projectFolder, sessionOf, checks, claude, spawn = safeSpawn, kill = killTree, now = Date.now, timeoutMs = FORK_TIMEOUT_MS, skillFile = SKILL, win = isWin() }) {
  const lock = createRunLock();
  const runs = new Map(); // pid -> the run (running, or finished within KEEP_MS)
  const waiters = new Map(); // pid -> [resolve] of wait() calls (the one-click run, server/session/oneclick.mjs)
  const fail = (error, status = 409) => Object.assign(new Error(error), { code: error, status });
  /** What the page sees of a run (no process handles, no prompt). */
  const view = (r) => (r ? { state: r.state, sid: r.sid, startedAt: r.startedAt, endedAt: r.endedAt ?? null, forkId: r.forkId ?? null, tokens: r.tokens ?? null, turns: r.turns ?? null, error: r.error ?? null, detail: r.detail ?? null, changed: r.changed ?? [], unexpected: r.unexpected ?? [], headMoved: !!r.headMoved, handoff: r.handoff ?? null, checks: r.checks ?? null, output: r.output ?? "", denied: r.denied ?? 0, timeoutMs } : null);

  function status(pid) {
    const r = runs.get(pid);
    if (r && r.state !== "running" && now() - r.endedAt > KEEP_MS) { runs.delete(pid); return { run: null }; }
    return { run: view(r) };
  }

  async function start(pid, body) {
    const { folder } = projectFolder(pid);
    const sid = String(body?.sid ?? "");
    const s = await sessionOf(pid, sid);
    if (!s) throw fail("unknown_session", 404);
    if (s.state !== "idle") throw fail("not_idle");
    // `--resume` finds a session under the Claude Code folder of the cwd: the session must belong to this very folder
    const names = new Set([path.resolve(folder)].concat((() => { try { return [fs.realpathSync.native(folder)]; } catch { return []; } })()).map((f) => projectDirName(f).toLowerCase()));
    if (s.dir && !names.has(String(s.dir).toLowerCase())) throw fail("other_folder");
    const cli = claude();
    if (!cli.found || !cli.cmd) throw fail("cli_missing");
    let skill;
    try { skill = skillBody(fs.readFileSync(skillFile, "utf8")); } catch { throw fail("no_skill", 500); }
    if (!lock.acquire(pid)) throw fail("busy");
    const run = { state: "running", sid, startedAt: now(), folder };
    runs.set(pid, run);
    try {
      run.before = await snapshot(folder);
      spawnRun(pid, run, cli.cmd, forkPrompt({ skill, now: localStamp(now()) }));
    } catch (e) { finishWith(pid, run, { error: "spawn", detail: String(e?.message ?? e).slice(0, 300) }); }
    return { ok: true, run: view(run) };
  }

  function spawnRun(pid, run, cmd, prompt, prompts = true) {
    const parser = createForkParser();
    let err = "", timedOut = false, spawnError = null, ended = false;
    const child = spawn(cmd.file, [...cmd.pre, ...forkArgs({ sid: run.sid, prompts })], { cwd: run.folder, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: process.env },
      (e) => { spawnError = e?.code || "spawn"; setImmediate(() => onEnd(-1)); });
    run.child = child;
    const timer = setTimeout(() => { timedOut = true; kill(child); }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (d) => parser.push(d));
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (d) => { err = (err + d).slice(-4000); });
    child.stdin?.on?.("error", () => { /* the CLI ended before reading it */ });
    child.stdin?.end?.(prompt);
    child.on("close", (code) => onEnd(code));
    async function onEnd(code) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      const st = parser.state;
      // a CLI without --permission-prompts: once more without it (dontAsk already refuses whatever is not allowed)
      if (prompts && !timedOut && !spawnError && !st.sessionId && code !== 0 && /unknown option.*permission-prompts/i.test(err)) return spawnRun(pid, run, cmd, prompt, false);
      const error = failureOf({ code, timedOut, stderr: err, result: st.result, spawnError });
      await finishWith(pid, run, { error, parsed: st, stderr: err });
    }
  }

  async function finishWith(pid, run, { error = null, detail = null, parsed = null, stderr = "" }) {
    try {
      const after = await snapshot(run.folder);
      const g = changedFiles(run.before ?? { head: null, files: {} }, after, parsed?.tools ?? [], { root: run.folder, win });
      Object.assign(run, g);
      const wrote = (run.before?.files?.[ALLOWED_FILES[0]] ?? null) !== (after.files[ALLOWED_FILES[0]] ?? null);
      run.error = error ?? (wrote ? null : "no_handoff");
      run.forkId = parsed?.sessionId ?? null;
      run.tokens = turnTokens(parsed?.usage);
      run.turns = parsed?.result?.turns ?? null;
      run.output = parsed?.result?.text ?? "";
      // the reason in the CLI's own words: its stderr, else (an API error such as an expired login) the result text
      run.detail = detail ?? (run.error && run.error !== "no_handoff" ? stderr.trim().split("\n").slice(-6).join("\n").slice(-600) || run.output.slice(0, 600) || null : null);
      run.denied = parsed?.denied ?? 0;
      try {
        const p = path.join(run.folder, ...ALLOWED_FILES[0].split("/"));
        const st = fs.lstatSync(p);
        run.handoff = st.isFile() && st.size <= 256 << 10 ? { text: fs.readFileSync(p, "utf8"), size: st.size, mtimeMs: st.mtimeMs } : null;
      } catch { run.handoff = null; }
      try { run.checks = await checks(pid, run.sid); } catch { run.checks = null; }
    } catch (e) {
      run.error ??= "failed";
      run.detail ??= String(e?.message ?? e).slice(0, 300);
    } finally {
      run.state = run.error ? "failed" : "done";
      run.endedAt = now();
      delete run.child; delete run.before;
      lock.release(pid);
      const w = waiters.get(pid) ?? [];
      waiters.delete(pid);
      for (const f of w) f(view(run));
    }
  }

  /** Resolves with the project's run once it has ended (at once when none runs). */
  function wait(pid) {
    const r = runs.get(pid);
    if (!r || r.state !== "running") return Promise.resolve(view(r));
    return new Promise((resolve) => { const w = waiters.get(pid) ?? []; w.push(resolve); waiters.set(pid, w); });
  }

  /** Server shutdown or tests: end a running fork (its own process tree only). */
  function stopAll() { for (const r of runs.values()) if (r.child) kill(r.child); }

  return { start, status, wait, stopAll, busy: (pid) => lock.busy(pid) };
}
