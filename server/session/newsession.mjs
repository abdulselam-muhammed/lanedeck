// "New session" (#125): the checks a main Claude Code session is judged by before the user leaves it, and the launch of the
// next session. The rules are pure, in ./logic.mjs; this file gathers the facts, starts the one process, and answers.
//   GET  /api/p/:p/session/checks?sid=<session id>   the checks of that main session (reports only: nothing is fixed or written)
//        -> { session, checks, handoff: "ok" | "missing" | "stale", firstMessage, handoffCommand, mode, cli: { found } }
//   POST /api/p/:p/session/open   { sid? }   start the next session: `claude --desktop` in the project folder (default), or a new
//        terminal window running `claude "<first message>"` (Settings: context.newSession = "terminal")
//        -> { ok, mode } | 4xx/5xx { error }
//   GET/POST /api/p/:p/session/handoff   "Write the handoff automatically" (#126): one turn of the session in a fork that writes
//        .lanedeck/handoff.md (server/session/fork.mjs); the GET is local-only, the POST also needs the CSRF token
//   GET/POST /api/p/:p/session/start { sid, name }   the one-click flow (#133, server/session/oneclick.mjs): checks, fixes, the
//        handoff, the new session on the old one's surface with its first message, the old -> new link; GET polls the run
//   POST /api/p/:p/session/cli {}           ask `claude auth status` again now (the header's and Settings' "Check again")
//   POST /api/p/:p/session/reopen { sid }   open the made session in Desktop again (the open step only: no fork, no first turn)
//   GET  /api/p/:p/session/links   the project's old -> new links: { links: [{ from, to, name, at, how, archived, deleted }] }
//        (`archived` / `deleted`: the new session is archived or deleted in Claude Desktop, server/desktop-sessions.mjs; the chip
//        shows it muted)
//   POST /api/p/:p/session/links/undo { from }   "Not continued (undo)": the link gets `undoneAt` (kept as history)
//   POST /api/p/:p/session/links/open { from }   open the link's new session in Desktop (`claude --desktop --resume <new>`)
// Both are local-only (the Settings guard: loopback socket, no proxy header, a loopback Host); the POST also needs the same
// Origin and the CSRF token. The folder is the project's repoPath from the config, never anything from the request. At most
// one launch per 5 s on this machine. The process is spawned with an argument array (never through a shell built from input),
// detached, and left alone: lanedeck never stops it. Each launch is noted in <config folder>/new-sessions.json (old session,
// project, time, mode), the old-to-new chain; nothing is ever deleted from it but the oldest entries past KEEP.
import fs from "node:fs";
import path from "node:path";
import { configPath, getConfig, projectById } from "../config.mjs";
import { isWin, platform as osPlatform, runFile, safeSpawn } from "../platform.mjs";
import { isPlainFile, lexists, readPlain, realRoot, safePath } from "../safepath.mjs";
import { addAgentsImport, addInstructions, setupStatus } from "../setup.mjs";
import { PROTOCOL_DIR } from "../protocol.mjs";
import { readState } from "../git/actions.mjs";
import { repoInfo } from "../git/graph.mjs";
import { git } from "../git/run.mjs";
import { isSessionId } from "../telegram/chat-logic.mjs";
import { resolveClaude } from "../telegram/chat.mjs";
import { createHandoffFork } from "./fork.mjs";
import { FIRST_MESSAGE, HANDOFF_COMMAND, HANDOFF_MAX_BYTES, buildChecks, launchAllowed, launchCommand, modeOf } from "./logic.mjs";
import { createOneClick, transcriptHead } from "./oneclick.mjs";
import { entrypointOf, suggestName, surfaceOf } from "./oneclick-logic.mjs";
import { desktopSessions, linkVerdict } from "../desktop-sessions.mjs";

const MAX_BODY = 4096;
const KEEP = 500;
/** How long a launch is watched for an early failure (a missing app, a refused flag) before it counts as started. */
const EARLY_EXIT_MS = 4000;
export const chainFile = () => path.join(path.dirname(configPath()), "new-sessions.json");

/** The project's `.lanedeck/handoff.md`: { exists, mtimeMs, text, unsafe }. Never through a symlink or out of the folder. */
export function readHandoff(repoPath) {
  let p;
  try { p = safePath(realRoot(repoPath), [PROTOCOL_DIR, "handoff.md"]); } catch { return { exists: false, unsafe: true }; }
  if (!lexists(p)) return { exists: false };
  if (!isPlainFile(p)) return { exists: false, unsafe: true };
  let st;
  try { st = fs.statSync(p); } catch { return { exists: false }; }
  const text = st.size <= HANDOFF_MAX_BYTES ? readPlain(p) : null;
  return { exists: true, mtimeMs: st.mtimeMs, size: st.size, text };
}

/** The git facts the checks read (server/git/actions.mjs readState), or null when the folder is no repository. */
export async function gitFacts(repoPath) {
  const info = await repoInfo(repoPath).catch(() => null);
  if (!info || info.bare) return null;
  const s = await readState(info);
  const facts = { branch: s.branch, detached: s.detached, dirty: s.dirty, conflicted: s.conflicted, upstream: s.upstream, ahead: s.ahead, behind: s.behind };
  return s.upstream || !s.branch || s.detached ? facts : { ...facts, ...(await originTwin(info.root ?? repoPath, s.branch)) };
}

/**
 * A branch with no upstream configured is not "never pushed" when origin/<branch> exists (a clone's main without tracking,
 * a push without -u): it is compared with that ref instead (#133). -> { upstream: { remote, ref, name, implicit }, ahead,
 * behind } or {} when there is no such ref (then it really was never pushed).
 */
export async function originTwin(root, branch) {
  const ref = `refs/remotes/origin/${branch}`;
  const has = await git(root, ["rev-parse", "--verify", "-q", ref], { timeout: 8000 });
  if (has.code !== 0) return {};
  const c = await git(root, ["rev-list", "--left-right", "--count", `HEAD...${ref}`], { timeout: 8000 });
  const m = c.code === 0 ? /^(\d+)\s+(\d+)/.exec(c.out.trim()) : null;
  if (!m) return {};
  return { upstream: { remote: "origin", ref: branch, name: `origin/${branch}`, implicit: true }, ahead: Number(m[1]), behind: Number(m[2]) };
}

/** Is the Claude Code CLI there? { cmd, found } (a configured path or PATH; a bare "claude" fallback counts as missing). */
export function findClaude(configured = getConfig().tools?.claude ?? null) {
  const cmd = resolveClaude(configured);
  const found = !!cmd && (path.isAbsolute(cmd.file) ? fs.existsSync(cmd.pre[0] ?? cmd.file) : false);
  return { cmd, found };
}

/** Is Windows Terminal on PATH? (looked up once a minute) */
let wtCache = null;
async function hasWt() {
  if (!isWin()) return false;
  if (wtCache && Date.now() - wtCache.at < 60e3) return wtCache.value;
  const r = await runFile("where", ["wt"], { timeout: 4000 });
  wtCache = { at: Date.now(), value: r.code === 0 && /wt(\.exe)?\s*$/im.test(r.out) };
  return wtCache.value;
}

/** Note one launch in the chain file (best effort; the oldest entries past KEEP drop off). */
function noteLaunch(entry, file = chainFile()) {
  try {
    let list = [];
    try { const j = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(j?.launches)) list = j.launches; } catch { /* none yet */ }
    list.push(entry);
    if (list.length > KEEP) list = list.slice(-KEEP);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, launches: list }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch (e) { console.error("new session: could not note the launch:", e.code || e.message); }
}

/**
 * Start a process and watch it for a moment: resolves { ok: true } once it runs (or ended with code 0 within EARLY_EXIT_MS),
 * { ok: false, error } when it could not start or ended with an error at once. The process is detached and never stopped here.
 */
export function startDetached(cmd, { spawn = safeSpawn, earlyMs = EARLY_EXIT_MS } = {}) {
  return new Promise((resolve) => {
    let done = false, err = "";
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let child;
    try {
      const opts = { cwd: cmd.cwd, detached: true, windowsHide: cmd.windowsHide, stdio: ["ignore", "ignore", "pipe"] };
      if (cmd.windowsVerbatimArguments) opts.windowsVerbatimArguments = true; // the cmd.exe line of a Windows Desktop launch
      child = spawn(cmd.file, cmd.args, opts,
        (e) => finish({ ok: false, error: e?.code === "ENOENT" ? "not_found" : "spawn" }));
    } catch { return resolve({ ok: false, error: "spawn" }); }
    const timer = setTimeout(() => finish({ ok: true }), earlyMs);
    timer.unref?.();
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (d) => { err = (err + d).slice(-600); });
    child.on?.("exit", (code) => finish(code === 0 ? { ok: true } : { ok: false, error: "exited", detail: err.trim().slice(-300) }));
    child.unref?.();
  });
}

/**
 * @param {object} o
 * @param {(pid: string) => Promise<object[]>} o.sessionsOf   the project's main sessions (server/inbox.mjs allAgents().sessions)
 * @param {(req) => boolean} o.isLocal                         the Settings read guard
 * @param {(req) => [number, string] | null} o.writeGuard     the Settings write guard (same origin + CSRF)
 * @param {Function} [o.start]                                 starts the launch (tests: a stub)
 * @param {object} [o.forkOptions]                             passed to createHandoffFork (tests: a fake spawn, a short timeout)
 */
export function createNewSession({ sessionsOf, isLocal, writeGuard, projectOf = projectById, start = startDetached, now = Date.now, claude = findClaude, wt = hasWt, platform = osPlatform, chain = chainFile, forkOptions = {}, oneClickOptions = {}, head = (s) => transcriptHead(s?.dir, s?.id), cliAuth = null, desktop = desktopSessions }) {
  // the CLI's sign-in state (server/session/cli-auth.mjs; server/index.mjs runs the one the header reads)
  const auth = cliAuth ?? { get: () => ({ state: "unknown", method: null, checkedAt: null }), refresh: async () => ({ state: "unknown", method: null, checkedAt: null }) };
  let lastLaunch = null;

  const fail = (error, status = 400) => Object.assign(new Error(error), { code: error, status });
  function projectFolder(pid) {
    const p = projectOf(pid);
    if (!p) throw fail("unknown_project", 404);
    if (!p.repoPath) throw fail("no_folder", 404);
    try { if (!fs.statSync(p.repoPath).isDirectory()) throw new Error(); } catch { throw fail("no_folder", 404); }
    return { project: p, folder: p.repoPath };
  }
  async function sessionOf(pid, sid) {
    if (!isSessionId(sid)) throw fail("bad_session");
    return (await sessionsOf(pid)).find((s) => s.id === sid) ?? null;
  }

  /** The checks of one main session of a project. */
  async function checks(pid, sid) {
    const { project, folder } = projectFolder(pid);
    const s = await sessionOf(pid, sid);
    const [git, rules] = [await gitFacts(folder), setupStatus(folder, getConfig().ui.lang, project.languages ?? null, { handoffInGit: project.handoffInGit === true })];
    const handoff = readHandoff(folder);
    const r = buildChecks({ session: s, git, rules: { files: rules.instructions.map((f) => ({ name: f.name, hasBlock: f.hasBlock })) }, handoff, now: now() });
    return {
      session: s ? { id: s.id, name: s.name, state: s.state, lastAt: s.lastAt, tokens: s.context?.tokens ?? null, coldCache: s.context?.coldCache === true, model: s.model ?? null } : null,
      ...r,
      firstMessage: FIRST_MESSAGE,
      handoffCommand: HANDOFF_COMMAND,
      mode: modeOf(getConfig()),
      cli: { found: claude().found, auth: auth.get() },
      fork: fork.status(pid).run,
      // the one-click flow (#133): where the next session opens, the name it is offered, and a run of this project if any
      ...(({ surface, from }) => ({ surface, surfaceFrom: from }))(surfaceOf(s ? entrypointOf(head(s)) : null, modeOf(getConfig()), platform())),
      suggestedName: suggestName(s?.name ?? ""),
      run: oneClick.status(pid).run,
    };
  }
  const fork = createHandoffFork({ projectFolder, sessionOf, checks, claude, now, ...forkOptions });
  /** launchCommand with this machine's facts (the platform, the CLI, Windows Terminal). */
  const command = async (o) => launchCommand({ ...o, platform: platform(), claude: claude().cmd, hasWt: o.mode === "terminal" ? await wt() : false, comspec: process.env.ComSpec || "cmd.exe" });
  const oneClick = createOneClick({
    projectFolder, sessionOf, checks, fork, claude, start, command, gitFacts, readHandoff, now, chain, head,
    addRules: addInstructions,
    addImport: addAgentsImport,
    rulesOf: (folder) => setupStatus(folder, getConfig().ui.lang).instructions,
    mode: () => modeOf(getConfig()),
    platform,
    auth,
    ...oneClickOptions,
  });

  /** Start the next session in the project's folder. */
  async function open(pid, body) {
    const { folder } = projectFolder(pid);
    const sid = body?.sid == null ? null : String(body.sid);
    if (sid != null && !isSessionId(sid)) throw fail("bad_session");
    if (!launchAllowed(lastLaunch, now())) throw fail("too_soon", 429);
    const mode = modeOf(getConfig());
    const cli = claude();
    if (!cli.found) throw fail("cli_missing", 409);
    let cmd;
    try { cmd = launchCommand({ mode, platform: platform(), claude: cli.cmd, cwd: folder, hasWt: mode === "terminal" ? await wt() : false, comspec: process.env.ComSpec || "cmd.exe" }); } catch (e) { throw fail(e.code || "spawn", 409); }
    lastLaunch = now();
    const r = await start(cmd);
    if (!r.ok) throw Object.assign(fail(r.error === "not_found" ? (mode === "terminal" ? "terminal_missing" : "cli_missing") : r.error === "exited" ? "launch_exited" : "spawn", 502), { detail: r.detail });
    noteLaunch({ at: now(), project: pid, from: sid, mode }, chain());
    return { ok: true, mode };
  }

  const reply = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); resolve(null); } else parts.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8") || "null")); } catch { resolve(null); } });
    req.on("error", () => resolve(null));
  });

  /** Start the one-click run (at most one launch per LAUNCH_GAP_MS on this machine). */
  async function startRun(pid, body) {
    projectFolder(pid);
    if (!launchAllowed(lastLaunch, now())) throw fail("too_soon", 429);
    const r = await oneClick.start(pid, body);
    lastLaunch = now();
    return r;
  }

  return {
    checks, open, fork, oneClick,
    /** For the tests: forget the last launch time. */
    resetLaunch() { lastLaunch = null; },
    /** GET /api/session/checks, POST /api/session/open, GET/POST /api/session/handoff (project-scoped). Returns false for any other path. */
    async handle(req, res, url, pid) {
      const p = url.pathname;
      if (!["/api/session/checks", "/api/session/open", "/api/session/handoff", "/api/session/start", "/api/session/reopen", "/api/session/links", "/api/session/links/undo", "/api/session/links/open", "/api/session/cli"].includes(p)) return false;
      try {
        if (p === "/api/session/links") {
          if (req.method !== "GET") throw fail("method", 405);
          if (!isLocal(req)) throw fail("local_only", 403);
          projectFolder(pid);
          const snap = await desktop.read().catch(() => null);
          const { links } = oneClick.links(pid);
          // the same verdict as the board (server/desktop-sessions.mjs): the chip and the card never disagree
          const board = new Map((await sessionsOf(pid).catch(() => [])).map((s) => [s.id, s]));
          const t = now();
          return reply(res, 200, { links: links.map((l) => ({ ...l, ...linkVerdict(l, { snap, onBoard: l.to ? board.get(l.to) : null, now: t }) })) }), true;
        }
        if (p === "/api/session/start" && req.method === "GET") {
          if (!isLocal(req)) throw fail("local_only", 403);
          projectFolder(pid);
          return reply(res, 200, oneClick.status(pid)), true;
        }
        if (p === "/api/session/checks") {
          if (req.method !== "GET") throw fail("method", 405);
          if (!isLocal(req)) throw fail("local_only", 403);
          return reply(res, 200, await checks(pid, url.searchParams.get("sid"))), true;
        }
        if (p === "/api/session/handoff" && req.method === "GET") {
          if (!isLocal(req)) throw fail("local_only", 403);
          projectFolder(pid);
          return reply(res, 200, fork.status(pid)), true;
        }
        if (req.method !== "POST") throw fail("method", 405);
        const refused = writeGuard(req);
        if (refused) return reply(res, refused[0], { error: "refused", message: refused[1] }), true;
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) throw fail("bad_request", 415);
        const body = (await readBody(req)) ?? {};
        if (p === "/api/session/cli") { projectFolder(pid); return reply(res, 200, { cli: await auth.refresh() }), true; } // "Check again"
        if (p === "/api/session/links/undo") return reply(res, 200, oneClick.undo(pid, body)), true;
        if (p === "/api/session/links/open") return reply(res, 200, await oneClick.openLink(pid, body)), true;
        const run = p === "/api/session/handoff" ? fork.start(pid, body) : p === "/api/session/start" ? startRun(pid, body) : p === "/api/session/reopen" ? oneClick.reopen(pid, body) : open(pid, body);
        return reply(res, 200, await run), true;
      } catch (e) {
        const code = typeof e.code === "string" && /^[\w-]+$/.test(e.code) ? e.code : "failed";
        if (!e.status) console.error("new session", e);
        return reply(res, e.status || 500, { error: code, ...(e.detail ? { detail: e.detail } : {}) }), true;
      }
    },
  };
}
