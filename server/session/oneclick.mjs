// The one-click "New session" (#133): the user gives the next session a name, and lanedeck does the rest, step by step:
//   checks   the checks of the old session (server/session/logic.mjs buildChecks); a session still working is never left
//   handoff  a missing or stale .lanedeck/handoff.md is written by the one-turn fork (server/session/fork.mjs)
//   secrets  the handoff is scanned again; anything that looks like a secret stops the run and nothing is sent
//   rules    a missing lanedeck rules block is added (server/setup.mjs addInstructions, the Setup page's own code)
//   git      uncommitted changes and unpushed commits are reported (never committed or pushed: that stays the human's call)
//   create   the new session, on the old one's surface (its transcript's `entrypoint`, else Settings):
//              Desktop:  `claude -p --session-id <new> -n <name>` runs the first message headless (read-only tools), then
//              terminal: a new terminal window running `claude --session-id <new> -n <name> "<first message>"`
//   open     Desktop: `claude --desktop --resume <new>` opens that session in Claude Desktop. It is started DETACHED with stdin and
//            stdout ignored (the CLI refuses --desktop with redirected output, and exits 1 when not detached). When it fails, the
//            session still exists: the dialog says so and offers to open it again (POST /api/session/reopen: the open step only),
//            `/resume` in Desktop, or the command to copy. When the first turn failed, `claude --desktop` opens the folder and
//            the first message is offered to paste.
//   link     old -> new is noted in <config folder>/new-sessions.json (the board shows "continued in <name>"), also when only
//            the open failed. The chip's menu can undo it ("Not continued": the entry gets `undoneAt`, kept as history) or open
//            the new session in Desktop again (the open step only, by the link: undo() and openLink() below)
// Every process is an argument array in the project folder from the config, never a shell built from input. One run per project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { killTree, safeSpawn } from "../platform.mjs";
import { isSessionId } from "../telegram/chat-logic.mjs";
import { createForkParser, createRunLock, turnTokens } from "./fork-logic.mjs";
import { shortTokens } from "../context-logic.mjs";
import { secretLines } from "./logic.mjs";
import { FIRST_TURN_TIMEOUT_MS, addLink, undoLink, cleanName, desktopMissing, desktopResumeArgs, entrypointOf, firstMessage, firstTurnArgs, firstTurnFailure, freshSteps, gitNote, linksOf, modelArg, planOf, rulesTargets, surfaceOf, terminalArgs } from "./oneclick-logic.mjs";

const KEEP_MS = 60 * 60e3; // a finished run is shown for this long
const OPEN_WAIT_MS = 20e3; // how long the open step waits for `claude --desktop --resume` to exit before it counts as started
/** A step's token line: "799K" read, "6K" written (never a dollar figure: see fork-logic.mjs turnTokens). */
const tokenVars = (t) => (t ? { read: shortTokens(t.read), output: shortTokens(t.output) } : {});
const HEAD_BYTES = 64 << 10;

/** The first bytes of a session's transcript (~/.claude/projects/<dir>/<id>.jsonl), for its `entrypoint`; "" when unreadable. */
export function transcriptHead(dir, sid, home = os.homedir()) {
  if (!isSessionId(sid) || typeof dir !== "string" || !/^[A-Za-z0-9._-]{1,255}$/.test(dir)) return "";
  const p = path.join(home, ".claude", "projects", dir, `${sid}.jsonl`);
  let fd;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** The link file's entries ([] when there is none). */
export function readLinks(file) {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(j?.launches) ? j.launches : []; } catch { return []; }
}
/** Add one entry to the link file (atomic rename; best effort). */
export const writeLink = (file, entry) => writeLinkList(file, addLink(readLinks(file), entry));
/** Write the whole link list (atomic rename; best effort): true when written. */
export function writeLinkList(file, list) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, launches: list }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch (e) { console.error("new session: could not note the link:", e.code || e.message); return false; }
}

/**
 * Run a CLI once and wait for it: { code, out, err, timedOut, spawnError }. The prompt (if any) goes on stdin.
 * `onOut` gets stdout as it comes (the stream-json parser).
 */
export function runOnce(cmd, { spawn = safeSpawn, kill = killTree, timeoutMs, input = null, onOut = null }) {
  return new Promise((resolve) => {
    let out = "", err = "", timedOut = false, spawnError = null, ended = false;
    const end = (code) => { if (ended) return; ended = true; clearTimeout(timer); resolve({ code, out, err, timedOut, spawnError }); };
    const child = spawn(cmd.file, cmd.args, { cwd: cmd.cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: process.env },
      (e) => { spawnError = e?.code || "spawn"; setImmediate(() => end(-1)); });
    const timer = setTimeout(() => { timedOut = true; kill(child); }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (d) => { if (onOut) onOut(d); else out = (out + d).slice(-4000); });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (d) => { err = (err + d).slice(-4000); });
    child.stdin?.on?.("error", () => { /* it ended before reading */ });
    child.stdin?.end?.(input ?? undefined);
    child.on("close", (code) => end(code));
  });
}

/**
 * @param {object} o
 * @param {(pid) => { project, folder }} o.projectFolder           throws a coded error
 * @param {(pid, sid) => Promise<object | null>} o.sessionOf       the session as the board lists it (id, name, state, dir, model)
 * @param {(pid, sid) => Promise<object>} o.checks                 the checks reply (server/session/newsession.mjs checks)
 * @param {object} o.fork                                          server/session/fork.mjs createHandoffFork()
 * @param {() => { cmd, found }} o.claude
 * @param {(cmd, opts?) => Promise<{ ok, error?, detail? }>} o.start starts a detached process, stdin and stdout ignored (a terminal
 *                                                                    window, Desktop): newsession.mjs startDetached
 * @param {(args) => Promise<object>} o.command                     server/session/logic.mjs launchCommand with the machine's facts
 */
export function createOneClick({
  projectFolder, sessionOf, checks, fork, claude, start, command, gitFacts, readHandoff, addRules, addImport = () => false, rulesOf,
  mode = () => "desktop", platform = () => process.platform, chain, now = Date.now, uuid = randomUUID, spawn = safeSpawn, kill = killTree,
  auth = { refresh: async () => ({ state: "unknown" }) },
  head = (s) => transcriptHead(s?.dir, s?.id), firstTimeoutMs = FIRST_TURN_TIMEOUT_MS,
}) {
  const lock = createRunLock();
  const runs = new Map();
  const fail = (error, status = 409) => Object.assign(new Error(error), { code: error, status });
  const view = (r) => (r ? {
    state: r.state, sid: r.sid, name: r.name, startedAt: r.startedAt, endedAt: r.endedAt ?? null, steps: r.steps,
    error: r.error ?? null, vars: r.vars ?? {}, detail: r.detail ?? null, git: r.git ?? null, surface: r.surface ?? null,
    surfaceFrom: r.surfaceFrom ?? null, result: r.result ?? null,
    // the command that opens the new session in Desktop, for the user to run (the id is a uuid: nothing to quote)
    openCommand: r.result?.to && r.result.surface === "desktop" ? `claude ${desktopResumeArgs(r.result.to).join(" ")}` : null,
    // the same session in a terminal, run in the project folder (the way on when Claude Desktop is not installed)
    terminalCommand: r.result?.to && r.result.surface === "desktop" ? `claude --resume ${r.result.to}` : null,
  } : null);

  function status(pid) {
    const r = runs.get(pid);
    if (r && r.state !== "running" && now() - r.endedAt > KEEP_MS) { runs.delete(pid); return { run: null }; }
    return { run: view(r) };
  }
  const links = (pid) => ({ links: linksOf(readLinks(chain()), pid) });

  async function begin(pid, body) {
    const { folder } = projectFolder(pid);
    const sid = String(body?.sid ?? "");
    if (!isSessionId(sid)) throw fail("bad_session", 400);
    const name = cleanName(body?.name);
    if (!name) throw fail("no_name", 400);
    const cli = claude();
    if (!cli.found || !cli.cmd) throw fail("cli_missing");
    if (!lock.acquire(pid)) throw fail("busy");
    const run = { state: "running", sid, name, startedAt: now(), steps: freshSteps(), folder, pid, cli: cli.cmd };
    runs.set(pid, run);
    run.done = go(run).catch((e) => finish(run, "failed", { detail: String(e?.message ?? e).slice(0, 300) })).finally(() => lock.release(pid));
    return { ok: true, run: view(run) };
  }

  const stepOf = (run, id) => run.steps.find((s) => s.id === id);
  function mark(run, id, state, key = null, vars = {}) {
    const s = stepOf(run, id);
    Object.assign(s, { state, key, vars });
    if (state === "running") s.startedAt = now();
    else if (s.startedAt) s.endedAt = now();
  }
  function finish(run, state, { error = null, vars = {}, detail = null } = {}) {
    if (run.state !== "running") return;
    for (const s of run.steps) if (s.state === "running") Object.assign(s, { state: state === "done" ? "done" : "failed", endedAt: now() });
    Object.assign(run, { state, error, vars, detail, endedAt: now() });
    delete run.cli;
    // a failed run may be a lost sign-in: the header and Settings learn it now, not at the next poll
    if (state === "failed") void Promise.resolve().then(() => auth.refresh()).catch(() => {});
  }
  /** Stop the run at a step: that step failed, the rest stay pending (nothing after it ran). */
  function stop(run, id, error, vars = {}, detail = null) {
    mark(run, id, "failed", `ns.one.err.${error}`, vars);
    finish(run, "failed", { error, vars, detail });
  }

  async function go(run) {
    const { pid, sid, folder } = run;
    // 1. the checks: first a signed-in CLI (the fork and the first turn need it), then the session's own checks
    mark(run, "checks", "running");
    const a = await auth.refresh();
    if (a.state === "missing") return stop(run, "checks", "cli_missing");
    if (a.state === "logged_out") return stop(run, "checks", "not_logged_in");
    const c = await checks(pid, sid);
    const session = await sessionOf(pid, sid);
    run.checks = c.checks;
    const plan = planOf({ session: c.session, checks: c.checks, handoff: c.handoff });
    if (plan.stop) return stop(run, "checks", plan.stop);
    mark(run, "checks", "done", "ns.one.step.checks.done", { n: c.checks.length });

    // 2. the handoff, through the fork when it is missing or stale
    if (!plan.writeHandoff) mark(run, "handoff", "skipped", "ns.one.step.handoff.fresh");
    else {
      mark(run, "handoff", "running", "ns.one.step.handoff.running");
      try { await fork.start(pid, { sid }); } catch (e) { return stop(run, "handoff", "fork", { why: e?.code ?? "failed" }); }
      const f = await fork.wait(pid);
      if (!f || f.state !== "done") return stop(run, "handoff", "fork", { why: f?.error ?? "failed" }, f?.detail ?? null);
      if (f.unexpected?.length) return stop(run, "handoff", "fork_unexpected", { files: f.unexpected.join(", ") });
      if (f.headMoved) return stop(run, "handoff", "fork_head");
      mark(run, "handoff", "done", f.tokens ? "ns.one.step.handoff.written" : "ns.one.step.handoff.writtenNoUsage", tokenVars(f.tokens));
    }

    // 3. no secret in the handoff (read again: the fork may have just written it). Nothing is sent when one is found.
    mark(run, "secrets", "running");
    const h = readHandoff(folder);
    if (h.unsafe) return stop(run, "secrets", "handoff_unsafe");
    if (!h.exists) return stop(run, "secrets", "no_handoff");
    if (h.text == null) return stop(run, "secrets", "handoff_big");
    const hits = secretLines(h.text);
    if (hits.length) return stop(run, "secrets", hits.length === 1 ? "secret" : "secrets", { lines: hits.join(", ") });
    mark(run, "secrets", "done", "ns.one.step.secrets.ok");

    // 4. the rules block (after the scan: a run stopped by a secret has changed nothing of its own)
    mark(run, "rules", "running");
    try {
      const t = rulesTargets(rulesOf(folder));
      if (t.stuck) return stop(run, "rules", "rules_failed");
      let r = { written: [], created: [], already: [] };
      if (t.files.length) {
        r = addRules(folder, t.files, { create: t.create });
        if (!r.written.length && !r.created.length && !r.already.length) return stop(run, "rules", "rules_failed");
      }
      const imported = t.importAgents && addImport(folder);
      const files = [...r.written, ...r.created, ...r.already];
      if (!files.length && !imported) mark(run, "rules", "skipped", "ns.one.step.rules.ok");
      else {
        const key = r.created.length ? "ns.one.step.rules.created" : !imported ? "ns.one.step.rules.added"
          : r.written.length ? "ns.one.step.rules.addedImport" : "ns.one.step.rules.importOnly";
        mark(run, "rules", "done", key, { files: (files.length ? files : ["AGENTS.md"]).join(", ") });
      }
    } catch (e) { return stop(run, "rules", "rules_failed", {}, String(e?.message ?? e).slice(0, 300)); }

    // 5. what is not committed or pushed: told, never fixed
    mark(run, "git", "running");
    const facts = await gitFacts(folder).catch(() => null);
    const g = gitNote(facts);
    run.git = g;
    if (g) mark(run, "git", "warn", "ns.one.step.git.warn", { dirty: g.dirty, ahead: g.ahead });
    else mark(run, "git", "done", "ns.one.step.git.ok");

    // 6. the new session, on the old one's surface
    const sf = surfaceOf(entrypointOf(head(session ?? { id: sid })), mode(), platform());
    Object.assign(run, { surface: sf.surface, surfaceFrom: sf.from });
    const model = modelArg(c.session?.model ?? session?.model);
    const newId = uuid();
    const base = { name: run.name, to: newId, surface: sf.surface, message: null, how: null, hint: null, maybeOpen: false, noDesktop: false, folderOpened: false };
    if (sf.surface === "terminal") {
      mark(run, "create", "running", "ns.one.step.create.terminal");
      const message = firstMessage({ oldName: c.session?.name ?? session?.name, oldId: sid, git: facts }).replace(/\n/g, " ");
      let cmd;
      try { cmd = await command({ mode: "terminal", cwd: folder, message, args: terminalArgs({ sid: newId, name: run.name, model }) }); } catch (e) { return stop(run, "create", e?.code || "spawn"); }
      const r = await start(cmd);
      if (!r.ok) return stop(run, "create", r.error === "not_found" ? "terminal_missing" : r.error === "exited" ? "launch_exited" : "spawn", {}, r.detail ?? null);
      mark(run, "create", "done", "ns.one.step.create.terminalDone");
      mark(run, "open", "skipped", "ns.one.step.open.terminal");
      return link(run, { ...base, how: "terminal" });
    }

    // Desktop: the first message runs headless in a new session with a known id and the name, then Desktop opens that session
    mark(run, "create", "running", "ns.one.step.create.desktop");
    const message = firstMessage({ oldName: c.session?.name ?? session?.name, oldId: sid, git: facts, headless: true });
    const first = await firstTurn(run, { sid: newId, name: run.name, model, message });
    if (first.error) {
      // the session could not be made headless: open Desktop on the folder with the first message to paste
      mark(run, "create", "warn", "ns.one.step.create.failed", { why: first.error });
      run.detail = first.detail ?? null;
      return openFolder(run, { ...base, to: null, message: firstMessage({ oldName: c.session?.name ?? session?.name, oldId: sid, git: facts }), how: "desktop-folder", hint: "paste" });
    }
    mark(run, "create", "done", first.tokens ? "ns.one.step.create.desktopDone" : "ns.one.step.create.desktopDoneNoUsage", tokenVars(first.tokens));
    return openSession(run, base);
  }

  /**
   * Open the made session in Desktop (detached, like any launch). On failure the session still exists: the step fails with the
   * CLI's words, the link is noted anyway, and the run ends "done" with how "desktop-unopened" so the dialog can offer reopen().
   */
  async function openSession(run, base) {
    mark(run, "open", "running", "ns.one.step.open.desktop");
    let r;
    // `--desktop --resume` hands the session over and exits: wait for its exit code (a refusal comes within seconds)
    try { r = await start(await command({ mode: "desktop", cwd: run.folder, args: desktopResumeArgs(base.to) }), { earlyMs: OPEN_WAIT_MS }); } catch (e) { r = { ok: false, error: e?.code || "spawn" }; }
    if (r.ok) {
      mark(run, "open", "done", "ns.one.step.open.desktopDone");
      run.detail = null;
      return link(run, { ...base, how: "desktop-session", hint: null, maybeOpen: false, noDesktop: false, folderOpened: false });
    }
    // exit 1 with nothing on stderr: what the CLI does when Desktop already has that session open (#133). Not a hard failure.
    const maybeOpen = r.error === "exited" && !String(r.detail ?? "").trim();
    const noDesktop = !maybeOpen && desktopMissing(r.detail);
    run.detail = r.detail ? String(r.detail).trim().split("\n").slice(-4).join("\n").slice(-400) : null;
    if (maybeOpen) mark(run, "open", "warn", "ns.one.step.open.maybeOpen", { name: run.name });
    else if (noDesktop) mark(run, "open", "failed", "ns.one.step.open.noDesktop", { name: run.name });
    else mark(run, "open", "failed", "ns.one.step.open.failed", { name: run.name });
    // a hard failure: Desktop on the project folder at least, where `/resume` lists the session (best effort)
    let folderOpened = false;
    if (!maybeOpen && !noDesktop) {
      try { folderOpened = (await start(await command({ mode: "desktop", cwd: run.folder }))).ok === true; } catch { /* the hints stay */ }
    }
    return link(run, { ...base, how: "desktop-unopened", hint: "resume", maybeOpen, noDesktop, folderOpened });
  }

  /** "Open it again": only the open step of a run whose session was made but not opened (never the fork or the first turn). */
  async function reopen(pid, body) {
    projectFolder(pid);
    const sid = String(body?.sid ?? "");
    if (!isSessionId(sid)) throw fail("bad_session", 400);
    const run = runs.get(pid);
    if (!run || run.sid !== sid || run.state === "running" || run.result?.how !== "desktop-unopened" || !run.result.to) throw fail("nothing_to_open");
    const cli = claude();
    if (!cli.found || !cli.cmd) throw fail("cli_missing");
    if (!lock.acquire(pid)) throw fail("busy");
    const { maybeOpen, noDesktop, folderOpened, ...base } = run.result;
    Object.assign(run, { state: "running", endedAt: null, error: null, vars: {}, detail: null, result: null, cli: cli.cmd, relink: true });
    run.done = openSession(run, base).catch((e) => finish(run, "failed", { detail: String(e?.message ?? e).slice(0, 300) })).finally(() => lock.release(pid));
    return { ok: true, run: view(run) };
  }

  async function openFolder(run, result) {
    mark(run, "open", "running", "ns.one.step.open.folder");
    let cmd;
    try { cmd = await command({ mode: "desktop", cwd: run.folder }); } catch (e) { return stop(run, "open", e?.code || "spawn"); }
    const r = await start(cmd);
    if (!r.ok) return stop(run, "open", r.error === "not_found" ? "cli_missing" : r.error === "exited" ? "launch_exited" : "spawn", {}, r.detail ?? null);
    mark(run, "open", "warn", "ns.one.step.open.folderDone");
    return link(run, result);
  }

  function link(run, result) {
    mark(run, "link", "running");
    // a reopen does not note the link again: it was noted when the session was made
    const ok = run.relink ? true : writeLink(chain(), { at: now(), project: run.pid, from: run.sid, to: result.to, name: run.name, mode: result.surface, how: result.how });
    mark(run, "link", ok ? "done" : "warn", ok ? "ns.one.step.link.done" : "ns.one.step.link.failed", { name: run.name });
    run.result = result;
    finish(run, "done", { detail: run.detail ?? null });
  }

  /** The headless first turn: { error: null, tokens } or { error, detail }. Once more without a flag an older CLI refuses. */
  async function firstTurn(run, { sid, name, model, message }, named = true, prompts = true) {
    const parser = createForkParser();
    const r = await runOnce({ file: run.cli.file, args: [...run.cli.pre, ...firstTurnArgs({ sid, name, model, named, prompts })], cwd: run.folder },
      { spawn, kill, timeoutMs: firstTimeoutMs, input: message, onOut: (d) => parser.push(d) });
    const st = parser.state;
    const f = firstTurnFailure({ code: r.code, timedOut: r.timedOut, stderr: r.err, result: st.result, spawnError: r.spawnError });
    if (f.retry === "name" && named) return firstTurn(run, { sid, name, model, message }, false, prompts);
    if (f.retry === "prompts" && prompts) return firstTurn(run, { sid, name, model, message }, named, false);
    if (f.error) return { error: f.error, detail: r.err.trim().split("\n").slice(-6).join("\n").slice(-600) || st.result?.text?.slice(0, 600) || null };
    return { error: null, tokens: turnTokens(st.usage), named };
  }

  /** "Not continued (undo)": the old session's latest link gets `undoneAt`; its chip goes away. */
  function undo(pid, body) {
    projectFolder(pid);
    const from = String(body?.from ?? "");
    if (!isSessionId(from)) throw fail("bad_session", 400);
    const r = undoLink(readLinks(chain()), { project: pid, from, at: now() });
    if (!r.undone) throw fail("no_link", 404);
    if (!writeLinkList(chain(), r.list)) throw fail("write_failed", 500);
    return { ok: true, ...links(pid) };
  }

  /** "Open <name>": the new session of the old one's link, in Desktop (`claude --desktop --resume <new>`, nothing else runs). */
  async function openLink(pid, body) {
    const { folder } = projectFolder(pid);
    const from = String(body?.from ?? "");
    if (!isSessionId(from)) throw fail("bad_session", 400);
    const to = linksOf(readLinks(chain()), pid).find((l) => l.from === from)?.to;
    if (!to || !isSessionId(to)) throw fail("nothing_to_open");
    const cli = claude();
    if (!cli.found || !cli.cmd) throw fail("cli_missing");
    if (!lock.acquire(pid)) throw fail("busy");
    try {
      let r;
      try { r = await start(await command({ mode: "desktop", cwd: folder, args: desktopResumeArgs(to) }), { earlyMs: OPEN_WAIT_MS }); } catch (e) { r = { ok: false, error: e?.code || "spawn" }; }
      if (r.ok) return { ok: true, to };
      // exit 1 with nothing on stderr: Desktop already has that session open (see openSession)
      if (r.error === "exited" && !String(r.detail ?? "").trim()) return { ok: true, to, maybeOpen: true };
      const detail = r.detail ? String(r.detail).trim().split("\n").slice(-4).join("\n").slice(-400) : undefined;
      throw Object.assign(fail(desktopMissing(r.detail) ? "no_desktop" : r.error === "not_found" ? "cli_missing" : "open_failed", 502), detail ? { detail } : {});
    } finally { lock.release(pid); }
  }

  return {
    start: begin, status, links, reopen, undo, openLink,
    /** For the tests: the promise of the project's run. */
    settled: (pid) => runs.get(pid)?.done ?? Promise.resolve(),
    busy: (pid) => lock.busy(pid),
  };
}
