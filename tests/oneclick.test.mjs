// The one-click "New session" (#133): the pure rules (the plan, the surface, the name, the first message, the CLI arguments, the
// link store) and the run itself against temp git repos with a stubbed fork and a fake CLI: nothing here ever starts Claude,
// Claude Desktop or a terminal. No servers, timers or child processes are left behind.
//   node --test tests/oneclick.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-oneclick-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG = path.join(tmp, "config.json");
fs.writeFileSync(CONFIG, JSON.stringify({ projects: [{ id: "demo-app", name: "demo-app", repoPath: tmp }] }));
process.env.LANEDECK_CONFIG = CONFIG;

const L = await import("../server/session/oneclick-logic.mjs");
const { createOneClick, readLinks, transcriptHead, writeLink } = await import("../server/session/oneclick.mjs");
const { FIRST_MESSAGE, buildChecks, launchCommand } = await import("../server/session/logic.mjs");
const { gitFacts, readHandoff } = await import("../server/session/newsession.mjs");
const { addAgentsImport, addInstructions, setupStatus } = await import("../server/setup.mjs");

const SID = "11111111-2222-4333-8444-555555555555";
const NEW = "99999999-8888-4777-8666-555555555555";
let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d); return d; };
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const put = (r, rel, text) => { const p = path.join(r, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const HANDOFF = "<!-- lanedeck protocol: 1 -->\n# Handoff\nWritten: 2026-12-22 14:05\n\n## Decisions\n- Reset links live 1 hour.\n\n## How to verify\n- `npm test`\n";
function repo({ handoff = HANDOFF, rules = true, push = true } = {}) {
  const r = dir();
  g(r, "init", "-q", "-b", "demo");
  put(r, ".gitignore", ".lanedeck/inbox/\n.lanedeck/handoff.md\n");
  put(r, "CLAUDE.md", rules ? "# Demo\n\n<!-- lanedeck:start -->\nrules\n<!-- lanedeck:end -->\n" : "# Demo\n");
  put(r, "a.txt", "1");
  g(r, "add", "."); g(r, "commit", "-q", "-m", "first");
  if (push) {
    const bare = dir();
    g(bare, "init", "-q", "--bare", "-b", "demo");
    g(r, "remote", "add", "origin", bare);
    g(r, "push", "-q", "-u", "origin", "demo");
  }
  if (handoff != null) put(r, ".lanedeck/handoff.md", handoff);
  return r;
}

// ---------- pure parts ----------
test("planOf: stops for a working session, an unknown one, an unsafe handoff; says whether a fork writes the handoff", () => {
  const ok = [{ id: "rules", status: "ok" }, { id: "handoff", key: "ns.check.handoff.fresh" }];
  assert.deepEqual(L.planOf({ session: { state: "idle" }, checks: ok, handoff: "ok" }), { stop: null, writeHandoff: false });
  assert.equal(L.planOf({ session: null, checks: ok, handoff: "ok" }).stop, "unknown_session");
  assert.equal(L.planOf({ session: { state: "run" }, checks: ok, handoff: "ok" }).stop, "not_idle");
  // waiting on a subagent: may go on when no fork is needed, not when one is
  assert.equal(L.planOf({ session: { state: "wait" }, checks: ok, handoff: "ok" }).stop, null);
  assert.equal(L.planOf({ session: { state: "wait" }, checks: ok, handoff: "stale" }).stop, "not_idle");
  const p = L.planOf({ session: { state: "idle" }, checks: [{ id: "rules", status: "warn" }], handoff: "missing" });
  assert.deepEqual(p, { stop: null, writeHandoff: true });
  assert.equal(L.planOf({ session: { state: "idle" }, checks: [{ id: "handoff", key: "ns.check.handoff.unsafe" }], handoff: "missing" }).stop, "handoff_unsafe");
});

test("rulesTargets: Claude Code must see the block: in CLAUDE.md, or in AGENTS.md through a CLAUDE.md import or no CLAUDE.md", () => {
  const T = (a, c) => L.rulesTargets([{ name: "AGENTS.md", ...a }, { name: "CLAUDE.md", ...c }]);
  const P = (files, create = false, importAgents = false, stuck = false) => ({ files, create, importAgents, stuck });
  // a CLAUDE.md: it has the block, or imports an AGENTS.md that has it; else the block goes into CLAUDE.md
  assert.deepEqual(T({ exists: false }, { exists: true }), P(["CLAUDE.md"]));
  assert.deepEqual(T({ exists: false }, { exists: true, hasBlock: true }), P([]));
  assert.deepEqual(T({ exists: true, hasBlock: true }, { exists: true, importsAgents: true }), P([]));
  assert.deepEqual(T({ exists: true, hasBlock: true }, { exists: true }), P(["CLAUDE.md"]), "a block only in AGENTS.md is not read next to a CLAUDE.md");
  assert.deepEqual(T({ exists: true }, { exists: true, importsAgents: true }), P(["CLAUDE.md"]));
  // no CLAUDE.md, an AGENTS.md: the block there if missing, and the import either way (#133: the second run)
  assert.deepEqual(T({ exists: true }, { exists: false }), P(["AGENTS.md"], false, true));
  assert.deepEqual(T({ exists: true, hasBlock: true }, { exists: false }), P([], false, true));
  // neither: a new CLAUDE.md
  assert.deepEqual(T({ exists: false }, { exists: false }), P(["CLAUDE.md"], "CLAUDE.md"));
  assert.deepEqual(T({ exists: false, symlink: true }, { exists: false }), P(["CLAUDE.md"], "CLAUDE.md"), "a symlinked AGENTS.md is never written");
  // a symlinked CLAUDE.md is neither written nor replaced, and gets no import next to it
  assert.deepEqual(T({ exists: true }, { exists: false, symlink: true }), P(["AGENTS.md"]));
  assert.deepEqual(T({ exists: true, hasBlock: true }, { exists: false, symlink: true }), P([]));
  assert.deepEqual(T({ exists: false }, { exists: false, symlink: true }), P([], false, false, true));
});

test("addInstructions / addAgentsImport: CLAUDE.md is created only when named; the import never touches an existing CLAUDE.md", () => {
  const r = dir();
  assert.deepEqual(addInstructions(r, ["CLAUDE.md"], { create: true }).created, [], "true still means AGENTS.md only (the Setup page)");
  assert.deepEqual(addInstructions(r, ["CLAUDE.md"], { create: "CLAUDE.md" }).created, ["CLAUDE.md"]);
  assert.match(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), /lanedeck:start/);
  assert.equal(addAgentsImport(r), false, "CLAUDE.md exists");
  const r2 = dir();
  fs.writeFileSync(path.join(r2, "AGENTS.md"), "# Agents\n");
  assert.equal(addAgentsImport(r2), true);
  assert.equal(fs.readFileSync(path.join(r2, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
});

test("surface: Desktop or the terminal from the transcript's entrypoint, else the Settings choice", () => {
  assert.equal(L.entrypointOf('{"type":"user","entrypoint":"claude-desktop","x":1}'), "claude-desktop");
  assert.equal(L.entrypointOf('{"type":"summary"}\n{"entrypoint":"cli"}'), "cli");
  assert.equal(L.entrypointOf("not json"), null);
  assert.deepEqual(L.surfaceOf("claude-desktop", "terminal"), { surface: "desktop", from: "transcript" });
  assert.deepEqual(L.surfaceOf("cli", "desktop"), { surface: "terminal", from: "transcript" });
  for (const e of ["sdk-cli", "claude-vscode", null]) {
    assert.deepEqual(L.surfaceOf(e, "terminal"), { surface: "terminal", from: "settings" });
    assert.deepEqual(L.surfaceOf(e, "desktop"), { surface: "desktop", from: "settings" });
  }
  // Claude Desktop runs on Windows and macOS only: on Linux (or anything else) never Desktop, whatever the transcript says
  for (const p of ["win32", "darwin"]) assert.deepEqual(L.surfaceOf("claude-desktop", "terminal", p), { surface: "desktop", from: "transcript" });
  for (const p of ["linux", "freebsd"]) {
    for (const e of ["claude-desktop", "cli", null]) for (const m of ["desktop", "terminal"]) assert.deepEqual(L.surfaceOf(e, m, p), { surface: "terminal", from: "platform" });
  }
});

test("desktopMissing: the CLI's words for a Claude Desktop that is not installed (loose: both parts)", () => {
  for (const d of ["Claude Desktop is not installed.", "Could not find Claude Desktop. Download it from claude.ai/download", "Error: Claude Desktop app not found"]) assert.equal(L.desktopMissing(d), true, d);
  for (const d of ["", null, "--desktop opens the Claude Desktop app and can't run non-interactively", "file not found"]) assert.equal(L.desktopMissing(d), false, String(d));
});

test("transcriptHead: reads the first bytes of the session's file only, and refuses odd names", () => {
  const home = dir();
  put(home, `.claude/projects/C--demo/${SID}.jsonl`, '{"entrypoint":"cli"}\n');
  assert.equal(L.entrypointOf(transcriptHead("C--demo", SID, home)), "cli");
  assert.equal(transcriptHead("../x", SID, home), "");
  assert.equal(transcriptHead("C--demo", "not-an-id", home), "");
  assert.equal(transcriptHead("C--demo", NEW, home), "");
});

test("names: cleaned of what a command line would read, and the suggestion counts up", () => {
  assert.equal(L.cleanName('  a "b" & c | d; e\n f  '), "a b c d e f");
  assert.equal(L.cleanName("x".repeat(200)).length, L.NAME_MAX);
  assert.equal(L.cleanName("\u202eevil"), "evil");
  assert.equal(L.suggestName("Auth refactor"), "Auth refactor (2)");
  assert.equal(L.suggestName("Auth refactor (2)"), "Auth refactor (3)");
  assert.equal(L.suggestName(""), "Session (2)");
  assert.ok(L.suggestName("y".repeat(80)).length <= L.NAME_MAX);
  assert.equal(L.modelArg("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(L.modelArg("<synthetic>"), null);
  assert.equal(L.modelArg("a b"), null);
});

test("firstMessage: the standing instruction, the old session, what is not committed or pushed, the read-only first turn", () => {
  const plain = L.firstMessage({ oldName: "Auth refactor", oldId: SID });
  assert.ok(plain.startsWith(FIRST_MESSAGE));
  assert.match(plain, /continues the session 'Auth refactor' \(id 11111111-/);
  assert.doesNotMatch(plain, /Not saved yet/);
  const git = { branch: "demo", dirty: { staged: 1, unstaged: 2, untracked: 0 }, conflicted: 0, upstream: { name: "origin/demo" }, ahead: 3, behind: 0 };
  const m = L.firstMessage({ oldName: "x", oldId: SID, git, headless: true });
  assert.match(m, /3 uncommitted changes in the working tree, 3 commits on demo not pushed to origin\/demo/);
  assert.match(m, /human's call/);
  assert.match(m, /only read and summarize/);
  assert.match(L.firstMessage({ oldName: "x", oldId: SID, git: { branch: "feat", dirty: {}, upstream: null, ahead: 0 } }), /the branch feat was never pushed/);
  assert.equal(L.gitNote({ branch: "demo", dirty: {}, upstream: { name: "o/d" }, ahead: 0 }), null);
});

test("arguments: the headless first turn reads only; Desktop resume takes the id alone; the terminal gets id, name, model", () => {
  const a = L.firstTurnArgs({ sid: NEW, name: "Auth (2)", model: "claude-opus-5-5" });
  assert.deepEqual(a.slice(0, 7), ["-p", "--session-id", NEW, "-n", "Auth (2)", "--model", "claude-opus-5-5"]);
  for (const f of ["--restricted", "--strict-mcp-config", "--output-format"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(a[a.indexOf("--system-prompt-snapshot") + 1], "off");
  assert.equal(a[a.indexOf("--tools") + 1], "Read,Glob,Grep,Bash");
  const allow = a[a.indexOf("--allowedTools") + 1].split(",");
  assert.ok(allow.every((x) => !/Write|Edit/.test(x)) && allow.filter((x) => x.startsWith("Bash(")).every((x) => x.startsWith("Bash(git ")));
  assert.ok(a[a.indexOf("--disallowedTools") + 1].split(",").includes("Write"));
  const old = L.firstTurnArgs({ sid: NEW, name: "x", named: false, prompts: false });
  assert.ok(!old.includes("-n") && !old.includes("--permission-prompts") && !old.includes("--model"));
  assert.deepEqual(L.desktopResumeArgs(NEW), ["--desktop", "--resume", NEW]);
  assert.deepEqual(L.terminalArgs({ sid: NEW, name: "x (2)", model: null }), ["--session-id", NEW, "-n", "x (2)"]);
  // the launch builder puts them before the message in the terminal, and in place of --desktop for Desktop
  const t = launchCommand({ mode: "terminal", platform: "linux", claude: { file: "/opt/claude", pre: [] }, cwd: "/w", message: "hi", args: L.terminalArgs({ sid: NEW, name: "x" }) });
  assert.deepEqual(t.args, ["-e", "/opt/claude", "--session-id", NEW, "-n", "x", "hi"]);
  const d = launchCommand({ mode: "desktop", platform: "linux", claude: { file: "/opt/claude", pre: [] }, cwd: "/w", args: L.desktopResumeArgs(NEW) });
  assert.deepEqual(d.args, ["--desktop", "--resume", NEW]);
  assert.deepEqual(launchCommand({ mode: "desktop", platform: "linux", claude: { file: "/opt/claude", pre: [] }, cwd: "/w" }).args, ["--desktop"]);
  // Windows: through cmd.exe (tests/newsession.test.mjs has the whole shape)
  const w = launchCommand({ mode: "desktop", platform: "win32", claude: { file: "C:/c/claude.exe", pre: [] }, cwd: "C:/w", comspec: "cmd.exe", args: L.desktopResumeArgs(NEW) });
  assert.deepEqual([w.file, w.args], ["cmd.exe", ["/d", "/s", "/c", `""C:/c/claude.exe" --desktop --resume ${NEW}"`]]);
  assert.throws(() => launchCommand({ mode: "terminal", platform: "win32", claude: { file: "C:/c/claude.exe", pre: [] }, cwd: "C:/w", message: "hi", args: ["-n", "a&b"] }), /unsafe_for_cmd/);
});

test("firstTurnFailure: the codes the page explains, and the flags an older CLI refuses", () => {
  assert.deepEqual(L.firstTurnFailure({ code: 0 }), { error: null });
  assert.equal(L.firstTurnFailure({ spawnError: "ENOENT" }).error, "cli_missing");
  assert.equal(L.firstTurnFailure({ timedOut: true }).error, "first_timeout");
  assert.deepEqual(L.firstTurnFailure({ code: 1, stderr: "error: unknown option '-n'" }), { error: "cli_too_old", retry: "name" });
  assert.deepEqual(L.firstTurnFailure({ code: 1, stderr: "error: unknown option '--permission-prompts'" }), { error: "cli_too_old", retry: "prompts" });
  assert.equal(L.firstTurnFailure({ code: 1, stderr: "OAuth session expired. Please run /login" }).error, "login");
  assert.equal(L.firstTurnFailure({ code: 1, stderr: "Session ID 9999 is already in use" }).error, "id_taken");
  assert.equal(L.firstTurnFailure({ code: 1, result: { ok: false, text: "overloaded" } }).error, "model_error");
  assert.equal(L.firstTurnFailure({ code: 2 }).error, "exited");
});

test("links: newest continuation per old session, per project; old entries without a name are left out; capped", () => {
  let list = [{ at: 1, project: "demo-app", from: SID, mode: "desktop" }]; // a #125 launch: no name
  list = L.addLink(list, { at: 2, project: "demo-app", from: SID, to: NEW, name: "A (2)", how: "desktop-session" });
  list = L.addLink(list, { at: 3, project: "other", from: SID, to: null, name: "B", how: "terminal" });
  list = L.addLink(list, { at: 4, project: "demo-app", from: SID, to: null, name: "A (3)", how: "desktop-folder" });
  assert.deepEqual(L.linksOf(list, "demo-app"), [{ from: SID, to: null, name: "A (3)", at: 4, how: "desktop-folder" }]);
  assert.equal(L.linksOf(list, "other")[0].name, "B");
  assert.deepEqual(L.linksOf(null, "demo-app"), []);
  assert.equal(L.addLink(Array.from({ length: 5 }, (_, i) => ({ i })), { i: 5 }, 3).map((e) => e.i).join(), "3,4,5");
  // the file: written atomically, read back, a broken file reads as empty
  const f = path.join(dir(), "new-sessions.json");
  assert.equal(writeLink(f, { at: 9, project: "demo-app", from: SID, to: NEW, name: "C" }), true);
  assert.equal(readLinks(f).length, 1);
  fs.writeFileSync(f, "{broken");
  assert.deepEqual(readLinks(f), []);
});

// ---------- the run, with a stubbed fork and a fake CLI ----------
/** A fake spawn: `act(args, input)` returns { rows, code, stderr, stdout } (or nothing: it hangs until killed). */
function fakeSpawn(act) {
  const calls = [];
  const spawn = (file, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
    c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
    c.stdin = new EventEmitter();
    c.stdin.end = (input) => setImmediate(() => {
      calls.push({ file, args, opts, input });
      const r = act(args, input);
      if (!r) return;
      for (const row of r.rows ?? []) c.stdout.emit("data", JSON.stringify(row) + "\n");
      if (r.stdout) c.stdout.emit("data", r.stdout);
      if (r.stderr) c.stderr.emit("data", r.stderr);
      c.emit("close", r.code ?? 0);
    });
    return c;
  };
  return { spawn, calls };
}
// a new session's first turn: two API responses (one of them in two events), and a total_cost_usd that is not the turn's own
const usage = { input_tokens: 5, cache_creation_input_tokens: 12000, cache_read_input_tokens: 30000, output_tokens: 800 };
const ok = (cost = 0.2) => ({ rows: [{ type: "system", subtype: "init", session_id: NEW },
  { type: "assistant", message: { id: "m1", usage, content: [{ type: "text", text: "Reading." }] } },
  { type: "assistant", message: { id: "m1", usage, content: [{ type: "tool_use", name: "Read", input: { file_path: "CLAUDE.md" } }] } },
  { type: "assistant", message: { id: "m2", usage: { ...usage, output_tokens: 200 }, content: [{ type: "text", text: "Summary." }] } },
  { type: "result", subtype: "success", is_error: false, result: "Summary.", total_cost_usd: cost, num_turns: 3, session_id: NEW }] });
/** The CLI: the headless first turn (`--desktop --resume` goes through the detached `start`). */
const cliOk = (args) => (args.includes("-p") ? ok() : { stdout: "" });

/** `startOk`: true / false, or (cmd) => the start result. */
function harness(r, { state = "idle", entry = "claude-desktop", act = cliOk, forkAct = null, model = "claude-opus-5-5", mode = "desktop", startOk = true, platform = "win32", authState = "ok" } = {}) {
  const order = [];
  const authCalls = [];
  const fake = fakeSpawn((args, input) => { order.push(args.includes("-p") ? "first-turn" : "cli"); return act(args, input); });
  const started = [];
  const forkRuns = [];
  let forkRun = null;
  const fork = {
    async start(pid, body) {
      order.push("fork");
      forkRuns.push(body.sid);
      const res = forkAct ? forkAct(r) : (put(r, ".lanedeck/handoff.md", HANDOFF), { state: "done", costUsd: 0.4, unexpected: [], headMoved: false });
      forkRun = res;
      return { ok: true, run: { state: "running" } };
    },
    wait: async () => forkRun,
  };
  const chainFile = path.join(dir(), "new-sessions.json");
  const sessions = { [SID]: { id: SID, name: "Auth refactor", state, dir: "C--demo", model } };
  const oc = createOneClick({
    projectFolder: (pid) => { if (pid !== "demo-app") throw Object.assign(new Error("x"), { code: "unknown_project", status: 404 }); return { project: { id: pid }, folder: r }; },
    sessionOf: async (pid, sid) => sessions[sid] ?? null,
    checks: async (pid, sid) => {
      order.push("checks");
      const s = sessions[sid];
      const res = buildChecks({ session: s, git: await gitFacts(r), rules: { files: setupStatus(r, "en").instructions.map((f) => ({ name: f.name, hasBlock: f.hasBlock })) }, handoff: readHandoff(r), now: Date.now() });
      return { session: s, ...res };
    },
    fork,
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    start: async (cmd, opts) => {
      order.push(cmd.args.includes("--resume") ? "desktop-resume" : `start:${cmd.args.includes("--desktop") ? "desktop" : "terminal"}`);
      started.push({ ...cmd, opts });
      return typeof startOk === "function" ? startOk(cmd) : startOk ? { ok: true } : { ok: false, error: "not_found" };
    },
    command: async (o) => launchCommand({ ...o, platform: "linux", claude: { file: "/opt/claude", pre: [] } }),
    gitFacts, readHandoff,
    addRules: (folder, files, opts) => { order.push("rules"); return addInstructions(folder, files, opts); },
    addImport: addAgentsImport,
    rulesOf: (folder) => setupStatus(folder, "en").instructions,
    mode: () => mode,
    platform: () => platform,
    auth: { refresh: async () => { authCalls.push(authCalls.length); return { state: authState }; } },
    chain: () => chainFile,
    uuid: () => NEW,
    spawn: fake.spawn,
    kill: (c) => setImmediate(() => c.emit("close", null)),
    head: () => (entry ? `{"entrypoint":"${entry}"}` : ""),
    firstTimeoutMs: 2000,
  });
  const run = async (name = "Auth refactor (2)") => { const s = await oc.start("demo-app", { sid: SID, name }); await oc.settled("demo-app"); return { started: s, run: oc.status("demo-app").run }; };
  return { oc, run, order, fake, started, forkRuns, chainFile, authCalls };
}
const states = (run) => Object.fromEntries(run.steps.map((s) => [s.id, s.state]));

test("run (Desktop, fresh handoff): no fork; the first turn runs headless, then Desktop opens that session; the link is kept", async () => {
  const r = repo();
  const h = harness(r);
  const { started, run } = await h.run();
  assert.equal(started.run.state, "running");
  assert.equal(run.state, "done", JSON.stringify(run));
  assert.deepEqual(h.order, ["checks", "first-turn", "desktop-resume"], "no fork, no rules; Desktop through the detached start");
  assert.deepEqual(states(run), { checks: "done", handoff: "skipped", secrets: "done", rules: "skipped", git: "done", create: "done", open: "done", link: "done" });
  assert.deepEqual(run.result, { name: "Auth refactor (2)", to: NEW, surface: "desktop", message: null, how: "desktop-session", hint: null, maybeOpen: false, noDesktop: false, folderOpened: false });
  assert.equal(run.terminalCommand, `claude --resume ${NEW}`);
  assert.equal(run.surface, "desktop"); assert.equal(run.surfaceFrom, "transcript");
  assert.equal(h.fake.calls.length, 1, "only the first turn is a piped run");
  const [first] = h.fake.calls;
  assert.deepEqual(first.args, L.firstTurnArgs({ sid: NEW, name: "Auth refactor (2)", model: "claude-opus-5-5" }));
  assert.equal(first.opts.cwd, r);
  assert.match(first.input, /^Read CLAUDE\.md, \.lanedeck\/handoff\.md, \.lanedeck\/map\.md and the last 20 commits/);
  assert.match(first.input, /continues the session 'Auth refactor' \(id 11111111/);
  // #133: `--desktop` refuses redirected output: the open is the detached start, waiting for the CLI's exit code
  const [open] = h.started;
  assert.deepEqual([open.file, open.args, open.cwd, open.windowsHide], ["/opt/claude", ["--desktop", "--resume", NEW], r, true]);
  assert.ok(open.opts.earlyMs >= 10e3);
  assert.equal(run.openCommand, `claude --desktop --resume ${NEW}`);
  // the first turn's own tokens (deduped by message id), never the total_cost_usd of the result row
  const create = run.steps.find((s) => s.id === "create");
  assert.deepEqual([create.key, create.vars], ["ns.one.step.create.desktopDone", { read: "84K", output: "1K" }]);
  assert.doesNotMatch(JSON.stringify(run), /0\.20|cost/);
  assert.deepEqual(readLinks(h.chainFile).map((e) => [e.from, e.to, e.name, e.how]), [[SID, NEW, "Auth refactor (2)", "desktop-session"]]);
  assert.deepEqual(h.oc.links("demo-app").links[0].name, "Auth refactor (2)");
});

test("run: a missing handoff is written by the fork first, a missing rules block is added; nothing is committed", async () => {
  const r = repo({ handoff: null, rules: false });
  const head = g(r, "rev-parse", "HEAD").trim();
  const h = harness(r);
  const { run } = await h.run();
  assert.equal(run.state, "done", JSON.stringify(run));
  assert.deepEqual(h.order, ["checks", "fork", "rules", "first-turn", "desktop-resume"]);
  assert.equal(run.steps.find((s) => s.id === "rules").key, "ns.one.step.rules.added");
  assert.equal(run.steps.find((s) => s.id === "handoff").key, "ns.one.step.handoff.writtenNoUsage", "the stub fork sent no usage");
  assert.deepEqual(h.forkRuns, [SID]);
  assert.equal(states(run).rules, "done");
  assert.equal(states(run).handoff, "done");
  assert.match(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), /lanedeck:start/);
  assert.equal(g(r, "rev-parse", "HEAD").trim(), head, "no commit");
  // the rules block is an uncommitted change now: the new session is told
  assert.equal(states(run).git, "warn");
  assert.match(h.fake.calls[0].input, /1 uncommitted change in the working tree/);
});

test("run: a secret in the handoff stops before anything is sent; the step names the lines only", async () => {
  const r = repo({ handoff: HANDOFF + "\napi_key = sk-ant-abcdefghijklmnopqrstuvwxyz012345\n", rules: false });
  const h = harness(r);
  const { run } = await h.run();
  assert.equal(run.state, "failed");
  assert.equal(run.error, "secret");
  assert.deepEqual(run.vars, { lines: "11" });
  assert.deepEqual(states(run), { checks: "done", handoff: "skipped", secrets: "failed", rules: "pending", git: "pending", create: "pending", open: "pending", link: "pending" });
  assert.deepEqual(h.order, ["checks"], "no first turn, no Desktop, no terminal");
  assert.equal(h.fake.calls.length, 0);
  assert.deepEqual(readLinks(h.chainFile), []);
  assert.doesNotMatch(JSON.stringify(run), /sk-ant/);
  assert.doesNotMatch(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), /lanedeck:start/, "the rules block waits for a clean scan");
});

test("run: a secret the fork itself wrote stops the run too", async () => {
  const r = repo({ handoff: null });
  const h = harness(r, { forkAct: (rr) => { put(rr, ".lanedeck/handoff.md", HANDOFF + "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n"); return { state: "done", unexpected: [], headMoved: false }; } });
  const { run } = await h.run();
  assert.equal(run.error, "secret");
  assert.deepEqual(h.order, ["checks", "fork"]);
});

test("run: a failed fork, or one that touched other files, stops the run", async () => {
  let h = harness(repo({ handoff: null }), { forkAct: () => ({ state: "failed", error: "timeout", detail: "slow" }) });
  let { run } = await h.run();
  assert.deepEqual([run.error, run.vars.why, run.detail], ["fork", "timeout", "slow"]);
  h = harness(repo({ handoff: null }), { forkAct: (rr) => { put(rr, ".lanedeck/handoff.md", HANDOFF); return { state: "done", unexpected: ["src/app.ts"], headMoved: false }; } });
  ({ run } = await h.run());
  assert.deepEqual([run.error, run.vars.files], ["fork_unexpected", "src/app.ts"]);
  assert.equal(h.fake.calls.length, 0);
});

test("run (Desktop): Desktop not installed -> said so, with `claude --resume <id>` for a terminal; no folder attempt", async () => {
  const h = harness(repo(), { startOk: () => ({ ok: false, error: "exited", detail: "Claude Desktop is not installed. Download it from claude.ai/download" }) });
  const { run } = await h.run();
  assert.equal(run.state, "done");
  const open = run.steps.find((s) => s.id === "open");
  assert.deepEqual([open.state, open.key], ["failed", "ns.one.step.open.noDesktop"]);
  assert.deepEqual([run.result.how, run.result.noDesktop, run.result.folderOpened], ["desktop-unopened", true, false]);
  assert.equal(run.terminalCommand, `claude --resume ${NEW}`);
  assert.deepEqual(h.order, ["checks", "first-turn", "desktop-resume"], "no Desktop on the folder either");
  assert.equal(readLinks(h.chainFile).length, 1, "linked anyway");
});

test("run (Desktop): the resume refused but Desktop opens on the folder -> folderOpened, the /resume way", async () => {
  const h = harness(repo(), { startOk: (cmd) => (cmd.args.includes("--resume") ? { ok: false, error: "exited", detail: "needs a subscription" } : { ok: true }) });
  const { run } = await h.run();
  assert.deepEqual([run.result.how, run.result.folderOpened, run.result.noDesktop, states(run).open], ["desktop-unopened", true, false, "failed"]);
  assert.deepEqual(h.order, ["checks", "first-turn", "desktop-resume", "start:desktop"]);
});

test("run: on Linux the next session is a terminal one even from a Desktop transcript", async () => {
  const h = harness(repo(), { platform: "linux" });
  const { run } = await h.run();
  assert.deepEqual([run.state, run.surface, run.surfaceFrom, run.result.how], ["done", "terminal", "platform", "terminal"]);
  assert.equal(h.fake.calls.length, 0, "no headless turn");
});

test("run: the CLI's sign-in is asked first; signed out or missing stops at the checks, before any fork; a failed run asks again", async () => {
  for (const [authState, error] of [["logged_out", "not_logged_in"], ["missing", "cli_missing"]]) {
    const h = harness(repo({ handoff: null }), { authState });
    const { run } = await h.run();
    assert.deepEqual([run.state, run.error, states(run).checks, states(run).handoff], ["failed", error, "failed", "pending"]);
    assert.equal(run.steps.find((s) => s.id === "checks").key, `ns.one.err.${error}`);
    assert.deepEqual(h.order, [], "no checks, no fork, no first turn");
    assert.deepEqual(h.forkRuns, []);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.authCalls.length, 2, "asked at the start, and again after the failed run");
  }
  // an older CLI without `auth status` ("unknown") never blocks
  const { run } = await harness(repo(), { authState: "unknown" }).run();
  assert.equal(run.state, "done");
});

test("run: a session still working is never left; an unknown one neither", async () => {
  const h = harness(repo(), { state: "run" });
  const { run } = await h.run();
  assert.deepEqual([run.state, run.error, states(run).checks], ["failed", "not_idle", "failed"]);
  assert.deepEqual(h.order, ["checks"]);
});

test("run (terminal): from a CLI session, a terminal window with the id, the name and the first message on one line", async () => {
  const r = repo();
  const h = harness(r, { entry: "cli", model: null });
  const { run } = await h.run("Next");
  assert.equal(run.state, "done", JSON.stringify(run));
  assert.equal(h.fake.calls.length, 0, "no headless turn");
  assert.equal(h.started.length, 1);
  const args = h.started[0].args;
  assert.deepEqual(args.slice(0, 6), ["-e", "/opt/claude", "--session-id", NEW, "-n", "Next"]);
  assert.ok(args.at(-1).startsWith(FIRST_MESSAGE) && !args.at(-1).includes("\n"));
  assert.deepEqual(states(run).open, "skipped");
  assert.deepEqual(run.result.how, "terminal");
  // the Settings choice decides when the transcript does not say
  const h2 = harness(repo(), { entry: "sdk-cli", mode: "terminal" });
  const r2 = (await h2.run()).run;
  assert.deepEqual([r2.surface, r2.surfaceFrom, r2.result.how], ["terminal", "settings", "terminal"]);
});

test("run (Desktop): an expired login falls back to Desktop on the folder with the first message to paste", async () => {
  const r = repo();
  const h = harness(r, { act: (args) => (args.includes("-p") ? { code: 1, stderr: "OAuth session expired. Please run /login." } : null) });
  const { run } = await h.run();
  assert.equal(run.state, "done", JSON.stringify(run));
  assert.equal(states(run).create, "warn");
  assert.equal(run.steps.find((s) => s.id === "create").vars.why, "login");
  assert.equal(states(run).open, "warn");
  assert.deepEqual(h.started.map((c) => c.args), [["--desktop"]]);
  assert.equal(run.result.how, "desktop-folder");
  assert.equal(run.result.hint, "paste");
  assert.equal(run.result.to, null);
  assert.ok(run.result.message.startsWith(FIRST_MESSAGE) && !/only read and summarize/.test(run.result.message));
  assert.match(run.detail, /OAuth session expired/);
  assert.equal(readLinks(h.chainFile)[0].to, null);
});

test("run (Desktop): the session was made but Desktop did not open it: said so, linked anyway; reopen redoes the open only", async () => {
  let refuse = true;
  const h = harness(repo(), { startOk: () => (refuse ? { ok: false, error: "exited", detail: "--resume with --desktop needs a Claude subscription" } : { ok: true }) });
  const { run } = await h.run();
  assert.equal(run.state, "done", "the session exists: not a failed run");
  assert.deepEqual(states(run), { checks: "done", handoff: "skipped", secrets: "done", rules: "skipped", git: "done", create: "done", open: "failed", link: "done" });
  assert.deepEqual([run.result.how, run.result.hint, run.result.to, run.result.name], ["desktop-unopened", "resume", NEW, "Auth refactor (2)"]);
  assert.deepEqual([run.result.noDesktop, run.result.folderOpened], [false, false], "the folder was tried, and refused too");
  assert.equal(run.steps.find((s) => s.id === "open").key, "ns.one.step.open.failed");
  assert.match(run.detail, /needs a Claude subscription/);
  assert.equal(run.openCommand, `claude --desktop --resume ${NEW}`);
  // the old card shows "continued in" even so
  assert.deepEqual(readLinks(h.chainFile).map((e) => [e.from, e.to, e.name, e.how]), [[SID, NEW, "Auth refactor (2)", "desktop-unopened"]]);
  assert.equal(h.oc.links("demo-app").links[0].name, "Auth refactor (2)");
  assert.deepEqual(h.order, ["checks", "first-turn", "desktop-resume", "start:desktop"], "then Desktop on the folder (best effort)");

  // "Open it again": the open (and link) steps only; no fork, no first turn, no second link
  await assert.rejects(h.oc.reopen("demo-app", { sid: "x" }), { code: "bad_session" });
  await assert.rejects(h.oc.reopen("demo-app", { sid: NEW }), { code: "nothing_to_open" });
  refuse = false;
  const again = await h.oc.reopen("demo-app", { sid: SID });
  assert.equal(again.run.state, "running");
  await h.oc.settled("demo-app");
  const after = h.oc.status("demo-app").run;
  assert.equal(after.state, "done", JSON.stringify(after));
  assert.deepEqual([states(after).open, states(after).create, after.result.how, after.detail], ["done", "done", "desktop-session", null]);
  assert.deepEqual(h.order, ["checks", "first-turn", "desktop-resume", "start:desktop", "desktop-resume"]);
  assert.equal(h.fake.calls.length, 1, "the first turn ran once");
  assert.deepEqual(h.forkRuns, []);
  assert.equal(readLinks(h.chainFile).length, 1);
  assert.deepEqual(h.started.map((c) => c.args), [["--desktop", "--resume", NEW], ["--desktop"], ["--desktop", "--resume", NEW]]);
  // a done run has nothing left to reopen
  await assert.rejects(h.oc.reopen("demo-app", { sid: SID }), { code: "nothing_to_open" });
});

test("run (Desktop): exit 1 with nothing on stderr reads as \"Desktop may already have it open\", not a hard failure", async () => {
  let n = 0;
  const h = harness(repo(), { startOk: (cmd) => (!cmd.args.includes("--resume") ? { ok: true } : ++n === 1 ? { ok: false, error: "exited", detail: "boom" } : { ok: false, error: "exited", detail: "" }) });
  const { run } = await h.run();
  assert.deepEqual([states(run).open, run.result.maybeOpen], ["failed", false]);
  await h.oc.reopen("demo-app", { sid: SID });
  await h.oc.settled("demo-app");
  const after = h.oc.status("demo-app").run;
  assert.equal(after.state, "done");
  const open = after.steps.find((s) => s.id === "open");
  assert.deepEqual([open.state, open.key, open.vars.name], ["warn", "ns.one.step.open.maybeOpen", "Auth refactor (2)"]);
  assert.deepEqual([after.result.how, after.result.maybeOpen, after.detail], ["desktop-unopened", true, null]);
  assert.equal(after.openCommand, `claude --desktop --resume ${NEW}`, "the command is still offered");
  // and it can still be opened again
  await h.oc.reopen("demo-app", { sid: SID });
  await h.oc.settled("demo-app");
  assert.equal(h.started.filter((c) => c.args.includes("--resume")).length, 3);
  assert.equal(h.started.filter((c) => !c.args.includes("--resume")).length, 1, "the folder only after the hard failure");
});

test("gitFacts: no upstream configured but origin/<branch> exists -> compared with it; 'never pushed' only without that ref", async () => {
  // a branch pushed without -u (a clone's main with tracking removed is the same): local == origin/<branch>
  const r = repo({ push: false });
  const bare = dir();
  g(bare, "init", "-q", "--bare", "-b", "demo");
  g(r, "remote", "add", "origin", bare);
  let f = await gitFacts(r);
  assert.equal(f.upstream, null, "no origin/demo yet");
  assert.equal(L.gitNote(f).noUpstream, true);
  assert.match(L.firstMessage({ oldName: "A", oldId: SID, git: f }), /never pushed/);
  g(r, "push", "-q", "origin", "demo"); // no -u
  assert.throws(() => g(r, "rev-parse", "--abbrev-ref", "@{u}"), "still no upstream configured");
  f = await gitFacts(r);
  assert.deepEqual([f.upstream?.name, f.upstream?.implicit, f.ahead, f.behind], ["origin/demo", true, 0, 0]);
  assert.equal(L.gitNote(f), null, "nothing to say about pushing");
  assert.doesNotMatch(L.firstMessage({ oldName: "A", oldId: SID, git: f }), /push/i);
  // one commit more: counted against origin/demo, not "never pushed"
  put(r, "b.txt", "2"); g(r, "add", "."); g(r, "commit", "-q", "-m", "second");
  f = await gitFacts(r);
  const note = L.gitNote(f);
  assert.deepEqual([note.ahead, note.upstream, note.noUpstream], [1, "origin/demo", false]);
  const msg = L.firstMessage({ oldName: "A", oldId: SID, git: f });
  assert.match(msg, /1 commit on demo not pushed to origin\/demo/);
  assert.doesNotMatch(msg, /never pushed/);
  // the checks say the same: ahead of origin/demo, not "no upstream"
  const pushed = buildChecks({ session: { id: SID, state: "idle", lastAt: Date.now() }, git: f, rules: { files: [] }, handoff: readHandoff(r), now: Date.now() }).checks.find((c) => c.id === "pushed");
  assert.equal(pushed.key, "ns.check.pushed.ahead");
});

test("run: the block only in AGENTS.md and no CLAUDE.md -> a CLAUDE.md with @AGENTS.md; a CLAUDE.md without either -> the block in it", async () => {
  // #133: the second run found the block in AGENTS.md (from the first) and made no CLAUDE.md
  let r = repo({ rules: false });
  fs.rmSync(path.join(r, "CLAUDE.md"));
  fs.writeFileSync(path.join(r, "AGENTS.md"), "# Agents\n\n<!-- lanedeck:start -->\nrules\n<!-- lanedeck:end -->\n");
  const agentsBefore = fs.readFileSync(path.join(r, "AGENTS.md"), "utf8");
  const h = harness(r);
  let { run } = await h.run();
  assert.equal(run.state, "done", JSON.stringify(run));
  let step = run.steps.find((s) => s.id === "rules");
  assert.deepEqual([step.state, step.key, step.vars.files], ["done", "ns.one.step.rules.importOnly", "AGENTS.md"]);
  assert.equal(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  assert.equal(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8"), agentsBefore, "the block is not written twice");
  assert.ok(!h.order.includes("rules"), "no block added");
  // a third run: CLAUDE.md imports AGENTS.md, which has the block -> nothing to do
  ({ run } = await harness(r).run());
  assert.deepEqual([states(run).rules, run.steps.find((s) => s.id === "rules").key], ["skipped", "ns.one.step.rules.ok"]);
  // a CLAUDE.md that neither has the block nor imports AGENTS.md: the block goes into CLAUDE.md
  r = repo({ rules: false });
  fs.writeFileSync(path.join(r, "AGENTS.md"), "# Agents\n\n<!-- lanedeck:start -->\nrules\n<!-- lanedeck:end -->\n");
  ({ run } = await harness(r).run());
  step = run.steps.find((s) => s.id === "rules");
  assert.deepEqual([step.key, step.vars.files], ["ns.one.step.rules.added", "CLAUDE.md"]);
  assert.match(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), /^# Demo\n[\s\S]*lanedeck:start/);
});

test("run: no instruction file at all -> the rules block goes into a new CLAUDE.md; only AGENTS.md -> AGENTS.md plus @AGENTS.md", async () => {
  let r = repo({ rules: false });
  fs.rmSync(path.join(r, "CLAUDE.md"));
  let { run } = await harness(r).run();
  assert.equal(run.state, "done", JSON.stringify(run));
  let step = run.steps.find((s) => s.id === "rules");
  assert.deepEqual([step.key, step.vars.files], ["ns.one.step.rules.created", "CLAUDE.md"]);
  assert.match(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), /lanedeck:start/);
  assert.equal(fs.existsSync(path.join(r, "AGENTS.md")), false);
  r = repo({ rules: false });
  fs.rmSync(path.join(r, "CLAUDE.md"));
  fs.writeFileSync(path.join(r, "AGENTS.md"), "# Agents\n");
  ({ run } = await harness(r).run());
  step = run.steps.find((s) => s.id === "rules");
  assert.deepEqual([step.key, step.vars.files], ["ns.one.step.rules.addedImport", "AGENTS.md"]);
  assert.match(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8"), /lanedeck:start/);
  assert.equal(fs.readFileSync(path.join(r, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
});

test("run: an older CLI without -n gets one more try without the name", async () => {
  const h = harness(repo(), { act: (args) => (args.includes("-p") ? (args.includes("-n") ? { code: 1, stderr: "error: unknown option '-n'" } : ok()) : null) });
  const { run } = await h.run();
  assert.equal(run.state, "done");
  const firsts = h.fake.calls.filter((c) => c.args.includes("-p"));
  assert.equal(firsts.length, 2);
  assert.ok(!firsts[1].args.includes("-n"));
});

test("start: refuses a bad id, an empty name, a second run of the same project", async (t) => {
  // the first turn's timeout timer is unref'd and the hanging fake child holds nothing: keep the loop alive, or the runner
  // ends the file before the timeout fires
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const h = harness(repo(), { act: (args) => (args.includes("-p") ? null : { stdout: "" }) }); // the first turn hangs until the timeout
  await assert.rejects(h.oc.start("demo-app", { sid: "x", name: "a" }), { code: "bad_session" });
  await assert.rejects(h.oc.start("demo-app", { sid: SID, name: ' ";& ' }), { code: "no_name" });
  await assert.rejects(h.oc.start("nope", { sid: SID, name: "a" }), { code: "unknown_project" });
  await h.oc.start("demo-app", { sid: SID, name: "a" });
  await assert.rejects(h.oc.start("demo-app", { sid: SID, name: "b" }), { code: "busy" });
  await h.oc.settled("demo-app");
  const run = h.oc.status("demo-app").run;
  assert.equal(run.steps.find((s) => s.id === "create").vars.why, "first_timeout");
  assert.equal(h.oc.busy("demo-app"), false);
});

// ---------- the routes ----------
const { createNewSession } = await import("../server/session/newsession.mjs");
function call(svc, method, url, { body, local, csrfOk } = {}) {
  const req = new EventEmitter();
  Object.assign(req, { method, headers: { "content-type": "application/json" }, local, csrfOk });
  const out = { status: 0, body: null };
  const res = { writeHead(s) { out.status = s; }, end(b) { out.body = JSON.parse(b); } };
  const p = svc.handle(req, res, new URL(url, "http://127.0.0.1"), "demo-app");
  setImmediate(() => { if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  return p.then((handled) => ({ handled, ...out }));
}

test("routes: checks offer the name and the surface; start runs once per 5 s; GET polls; links list old -> new", async () => {
  const r = repo();
  const fake = fakeSpawn(cliOk);
  const chainFile = path.join(dir(), "new-sessions.json");
  let clock = 5_000_000;
  let refreshed = 0;
  const svc = createNewSession({
    sessionsOf: async () => [{ id: SID, name: "Auth refactor", state: "idle", lastAt: Date.now(), dir: "C--demo", model: "claude-opus-5-5", context: { tokens: 1000 } }],
    isLocal: (req) => req.local !== false,
    writeGuard: (req) => (req.csrfOk === false ? [403, "no"] : null),
    projectOf: (pid) => (pid === "demo-app" ? { id: "demo-app", repoPath: r } : null),
    start: async () => ({ ok: true }),
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    wt: async () => false,
    platform: () => "win32",
    now: () => clock,
    chain: () => chainFile,
    head: () => '{"entrypoint":"claude-desktop"}',
    oneClickOptions: { spawn: fake.spawn, uuid: () => NEW, kill: () => {} },
    cliAuth: { get: () => ({ state: "ok", method: "claude.ai", checkedAt: 1 }), refresh: async () => { refreshed++; return { state: "ok", method: "claude.ai", checkedAt: 2 }; } },
  });
  const c = await call(svc, "GET", `/api/session/checks?sid=${SID}`);
  assert.equal(c.status, 200);
  assert.deepEqual([c.body.surface, c.body.surfaceFrom, c.body.suggestedName, c.body.run], ["desktop", "transcript", "Auth refactor (2)", null]);
  assert.deepEqual(c.body.cli, { found: true, auth: { state: "ok", method: "claude.ai", checkedAt: 1 } }, "the cache, no spawn");
  assert.equal(refreshed, 0);
  // "Check again": a POST behind the write guard
  assert.equal((await call(svc, "POST", "/api/session/cli", { body: {}, csrfOk: false })).status, 403);
  const again = await call(svc, "POST", "/api/session/cli", { body: {} });
  assert.deepEqual([again.status, again.body.cli.checkedAt, refreshed], [200, 2, 1]);
  assert.equal((await call(svc, "POST", "/api/session/start", { body: { sid: SID, name: "N" }, csrfOk: false })).status, 403);
  assert.equal((await call(svc, "GET", "/api/session/start", { local: false })).status, 403);
  const s = await call(svc, "POST", "/api/session/start", { body: { sid: SID, name: "Auth refactor (2)" } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.run.state, "running");
  assert.equal((await call(svc, "POST", "/api/session/start", { body: { sid: SID, name: "again" } })).status, 429);
  await svc.oneClick.settled("demo-app");
  const g2 = await call(svc, "GET", "/api/session/start");
  assert.equal(g2.body.run.state, "done", JSON.stringify(g2.body));
  assert.equal(g2.body.run.result.how, "desktop-session");
  const l = await call(svc, "GET", "/api/session/links");
  assert.deepEqual(l.body.links.map((x) => [x.from, x.to, x.name]), [[SID, NEW, "Auth refactor (2)"]]);
  clock += 6000;
  assert.equal((await call(svc, "POST", "/api/session/start", { body: { sid: SID, name: "" } })).status, 400);
});
