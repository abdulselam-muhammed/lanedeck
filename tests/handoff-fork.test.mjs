// "Write the handoff automatically" (#126): the fork's argument builder and prompt, its stream parser, the changed-files guard,
// the one-run-per-project lock, and the whole run against temp git repos with a FAKE spawn (no claude process is ever started
// here). No servers, timers or child processes are left behind.
//   node --test tests/handoff-fork.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-fork-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG = path.join(tmp, "config.json");
fs.writeFileSync(CONFIG, JSON.stringify({ projects: [{ id: "demo-app", name: "demo-app", repoPath: tmp }] }));
process.env.LANEDECK_CONFIG = CONFIG;

const { ALLOWED_FILES, FORK_DENY, changedFiles, createForkParser, createRunLock, failureOf, forkArgs, forkPrompt, localStamp, relPath, skillBody, turnTokens } = await import("../server/session/fork-logic.mjs");
const { createHandoffFork, snapshot } = await import("../server/session/fork.mjs");
const { createNewSession } = await import("../server/session/newsession.mjs");
const { projectDirName } = await import("../server/telegram/chat-logic.mjs");

const SID = "11111111-2222-4333-8444-555555555555";
let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d); return d; };
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const put = (r, rel, text) => { const p = path.join(r, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
function repo() {
  const r = dir();
  g(r, "init", "-q", "-b", "demo");
  put(r, ".gitignore", ".lanedeck/inbox/\n.lanedeck/handoff.md\n.env\n");
  put(r, "CLAUDE.md", "<!-- lanedeck:start -->\nrules\n<!-- lanedeck:end -->\n");
  put(r, ".lanedeck/map.md", "# Work map\n");
  put(r, "src/a.ts", "export const a = 1;\n");
  g(r, "add", "."); g(r, "commit", "-q", "-m", "first");
  put(r, "notes.txt", "an untracked file that was there before\n");
  return r;
}
const HANDOFF = "# Handoff\nWritten: 2026-12-22 14:05\n\n## Decisions\n- A decision.\n";

// ---------- pure parts ----------
test("forkArgs: a restricted one-turn fork that may only write the two files", () => {
  const a = forkArgs({ sid: SID });
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.deepEqual(a.slice(0, 4), ["-p", "--resume", SID, "--fork-session"]);
  assert.equal(at("--output-format"), "stream-json");
  assert.ok(a.includes("--restricted"));
  assert.equal(at("--permission-mode"), "dontAsk");
  assert.equal(at("--permission-prompts"), "none");
  assert.ok(a.includes("--strict-mcp-config") && !a.includes("--mcp-config"));
  assert.equal(at("--tools"), "Read,Write,Edit");
  assert.equal(at("--allowedTools"), "Read,Write(./.lanedeck/handoff.md),Edit(./.lanedeck/handoff.md),Write(./.lanedeck/map.md),Edit(./.lanedeck/map.md)");
  assert.ok(at("--disallowedTools").split(",").includes("Bash"));
  assert.deepEqual(FORK_DENY.filter((x) => at("--allowedTools").includes(x)), []);
  for (const bad of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "bypassPermissions", "acceptEdits"]) assert.ok(!a.includes(bad), bad);
  assert.ok(!forkArgs({ sid: SID, prompts: false }).includes("--permission-prompts"));
});

test("forkPrompt and skillBody: the skill without front matter, the time, and 'only this file'", () => {
  const skill = skillBody("---\nname: handoff\ndescription: x\n---\n\n# lanedeck: hand the work over\n\n1. Read it.\n");
  assert.equal(skill, "# lanedeck: hand the work over\n\n1. Read it.");
  const p = forkPrompt({ skill, now: "2026-12-22 14:05" });
  assert.match(p, /FORK of this session/);
  assert.match(p, /2026-12-22 14:05/);
  assert.match(p, /Do not commit/);
  assert.ok(p.endsWith(skill));
  assert.match(localStamp(new Date(2026, 11, 22, 9, 5).getTime()), /^2026-12-22 09:05$/);
  // the real skill file is there and has its body
  const real = skillBody(fs.readFileSync(path.join(import.meta.dirname, "..", "plugin", "skills", "handoff", "SKILL.md"), "utf8"));
  assert.match(real, /\.lanedeck\/handoff\.md/);
  assert.ok(!real.startsWith("---"));
});

test("createForkParser: the fork id, the files tools touched, denials, the turn's own tokens, the result; broken lines are counted", () => {
  const p = createForkParser();
  const u1 = { input_tokens: 3, cache_creation_input_tokens: 403000, cache_read_input_tokens: 396000, output_tokens: 2500 };
  const rows = [
    { type: "system", subtype: "init", session_id: "fork-1" },
    // one API response in two events (same id, same usage): counted once
    { type: "assistant", message: { id: "msg_1", usage: u1, content: [{ type: "text", text: "ok" }] } },
    { type: "assistant", message: { id: "msg_1", usage: u1, content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/CLAUDE.md" } }] } },
    { type: "assistant", message: { id: "msg_2", usage: { input_tokens: 10, cache_read_input_tokens: 400000, output_tokens: 3000 }, content: [{ type: "tool_use", name: "Write", input: { file_path: "/w/.lanedeck/handoff.md", content: "x" } }] } },
    { type: "system", subtype: "permission_denied" },
    // the fork inherits the parent's cost state: this total is the whole history, never shown
    { type: "result", subtype: "success", is_error: false, result: "Wrote it.", total_cost_usd: 346.93, num_turns: 3, session_id: "fork-1" },
  ];
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n";
  p.push(text.slice(0, 50)); p.push(text.slice(50));
  const s = p.state;
  assert.equal(s.sessionId, "fork-1");
  assert.deepEqual(s.tools, [{ name: "Read", file: "/w/CLAUDE.md" }, { name: "Write", file: "/w/.lanedeck/handoff.md" }]);
  assert.equal(s.denied, 1);
  assert.equal(s.bad, 1);
  assert.deepEqual(s.result, { ok: true, subtype: "success", text: "Wrote it.", turns: 3 });
  assert.deepEqual(turnTokens(s.usage), { read: 3 + 403000 + 396000 + 10 + 400000, output: 5500, calls: 2 });
  assert.equal(turnTokens(createForkParser().state.usage), null, "no response: no figure");
});

test("relPath: inside, outside, climbing out, Windows case", () => {
  assert.deepEqual(relPath("/w/app", "/w/app/.lanedeck/handoff.md"), { rel: ".lanedeck/handoff.md", outside: false });
  assert.deepEqual(relPath("/w/app", ".lanedeck/./map.md"), { rel: ".lanedeck/map.md", outside: false });
  assert.equal(relPath("/w/app", "/w/other/x").outside, true);
  assert.equal(relPath("/w/app", "/w/app-2/x").outside, true);
  assert.equal(relPath("/w/app", "../x").outside, true);
  assert.deepEqual(relPath("C:\\Work\\App", "c:\\work\\app\\.lanedeck\\handoff.md", { win: true }), { rel: ".lanedeck/handoff.md", outside: false });
});

test("changedFiles: only the two files is clean; anything else is unexpected, a git-ignored write too", () => {
  const before = { head: "abc", files: { ".lanedeck/handoff.md": null, ".lanedeck/map.md": "10:1", "notes.txt": "5:1" } };
  const only = { head: "abc", files: { ".lanedeck/handoff.md": "90:2", ".lanedeck/map.md": "12:2", "notes.txt": "5:1" } };
  assert.deepEqual(changedFiles(before, only), { changed: [".lanedeck/handoff.md", ".lanedeck/map.md"], unexpected: [], headMoved: false });
  const more = { head: "abc", files: { ...only.files, "src/a.ts": "30:3" } };
  assert.deepEqual(changedFiles(before, more).unexpected, ["src/a.ts"]);
  const gone = { head: "abc", files: { ...only.files, "notes.txt": null } };
  assert.deepEqual(changedFiles(before, gone).unexpected, ["notes.txt"]);
  // a write to an ignored file shows only in the tool calls; a Read is not a change
  const tools = [{ name: "Read", file: "/w/app/src/b.ts" }, { name: "Write", file: "/w/app/.env" }, { name: "Edit", file: "/w/app/.lanedeck/handoff.md" }, { name: "Write", file: "/etc/hosts" }];
  const r = changedFiles(before, only, tools, { root: "/w/app" });
  assert.deepEqual(r.unexpected.sort(), ["/etc/hosts", ".env"].sort());
  assert.equal(changedFiles(before, { ...only, head: "def" }).headMoved, true);
  // Windows: the same file in another case is the allowed one
  assert.deepEqual(changedFiles({ files: {} }, { files: {} }, [{ name: "Write", file: "C:\\W\\App\\.LANEDECK\\HANDOFF.md" }], { root: "c:/w/app", win: true }).unexpected, []);
});

test("createRunLock: one run per project", () => {
  const l = createRunLock();
  assert.equal(l.acquire("a"), true);
  assert.equal(l.acquire("a"), false);
  assert.equal(l.acquire("b"), true);
  assert.equal(l.busy("a"), true);
  l.release("a");
  assert.equal(l.acquire("a"), true);
});

test("failureOf: the codes the page explains", () => {
  assert.equal(failureOf({ code: -1, spawnError: "ENOENT" }), "cli_missing");
  assert.equal(failureOf({ code: null, timedOut: true }), "timeout");
  assert.equal(failureOf({ code: 1, stderr: "error: unknown option '--restricted'" }), "cli_too_old");
  assert.equal(failureOf({ code: 1, stderr: "No conversation found with session ID: x" }), "no_conversation");
  assert.equal(failureOf({ code: 0, result: { ok: false } }), "model_error");
  assert.equal(failureOf({ code: 2 }), "exited");
  assert.equal(failureOf({ code: 0, result: { ok: true } }), null);
});

test("snapshot: every changed and untracked file, the two allowed files, and HEAD", async () => {
  const r = repo();
  const s = await snapshot(r);
  assert.ok(s.ok);
  assert.match(s.head, /^[0-9a-f]{40}$/);
  assert.ok(s.files["notes.txt"]);
  assert.equal(s.files[".lanedeck/handoff.md"], null);
  assert.ok(s.files[".lanedeck/map.md"]);
});

// ---------- the run, with a fake CLI ----------
/** A fake spawn: `act(cwd, args, prompt)` runs when the prompt arrives and returns { rows, code, stderr } (or nothing: it hangs). */
function fakeSpawn(act) {
  const calls = [];
  const spawn = (file, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
    c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
    c.stdin = new EventEmitter();
    c.exitCode = null;
    c.stdin.end = (prompt) => setImmediate(() => {
      calls.push({ file, args, opts, prompt });
      const r = act(opts.cwd, args, prompt);
      if (!r) return;
      for (const row of r.rows ?? []) c.stdout.emit("data", JSON.stringify(row) + "\n");
      if (r.stderr) c.stderr.emit("data", r.stderr);
      c.exitCode = r.code ?? 0;
      c.emit("close", r.code ?? 0);
    });
    return c;
  };
  return { spawn, calls };
}
const writes = (cwd, rel, text) => { put(cwd, rel, text); return { type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path.join(cwd, ...rel.split("/")), content: text } }] } }; };
const done = (cost = 0.5) => ({ type: "result", subtype: "success", is_error: false, result: "Wrote .lanedeck/handoff.md.", total_cost_usd: cost, num_turns: 2, session_id: "fork-9" });
function forkOf(r, act, { state = "idle", dirName = projectDirName(path.resolve(r)), timeoutMs = 60e3, kill } = {}) {
  const fake = fakeSpawn(act);
  const checked = [];
  const f = createHandoffFork({
    projectFolder: (pid) => { if (pid !== "demo-app") throw Object.assign(new Error("x"), { code: "unknown_project", status: 404 }); return { project: { id: pid }, folder: r }; },
    sessionOf: async (pid, sid) => (sid === SID ? { id: SID, state, dir: dirName } : null),
    checks: async (pid, sid) => { checked.push(sid); return { handoff: "ok", checks: [] }; },
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    spawn: fake.spawn,
    kill: kill ?? ((c) => setImmediate(() => c.emit("close", null))),
    timeoutMs,
  });
  return { f, fake, checked };
}
const until = async (f, pid = "demo-app") => { for (let i = 0; i < 400; i++) { const r = f.status(pid).run; if (r && r.state !== "running") return r; await new Promise((ok) => setTimeout(ok, 10)); } throw new Error("the run did not end"); };

test("run: the fork writes only the handoff -> done, the guard is clean, the checks run again, nothing is committed", async () => {
  const r = repo();
  const head = g(r, "rev-parse", "HEAD").trim();
  const { f, fake, checked } = forkOf(r, (cwd) => ({ rows: [{ type: "system", subtype: "init", session_id: "fork-9" }, writes(cwd, ".lanedeck/handoff.md", HANDOFF), done(0.61)] }));
  const started = await f.start("demo-app", { sid: SID });
  assert.equal(started.run.state, "running");
  const run = await until(f);
  assert.equal(run.state, "done", JSON.stringify(run));
  assert.equal(run.error, null);
  assert.deepEqual(run.changed, [".lanedeck/handoff.md"]);
  assert.deepEqual(run.unexpected, []);
  assert.equal(run.headMoved, false);
  assert.equal(run.forkId, "fork-9");
  assert.equal(run.tokens, null, "the fake fork sent no usage");
  assert.equal("costUsd" in run, false, "the inherited total_cost_usd is never shown");
  assert.equal(run.handoff.text, HANDOFF);
  assert.deepEqual(run.checks, { handoff: "ok", checks: [] });
  assert.deepEqual(checked, [SID]);
  assert.equal(g(r, "rev-parse", "HEAD").trim(), head, "no commit");
  // the spawn: an argument array in the project folder, the prompt on stdin
  const c = fake.calls[0];
  assert.equal(c.file, "/opt/claude");
  assert.deepEqual(c.args, forkArgs({ sid: SID }));
  assert.equal(c.opts.cwd, r);
  assert.match(c.prompt, /handoff/);
  assert.equal(f.busy("demo-app"), false, "the lock is released");
});

test("run: anything else that changed is reported as unexpected (a tracked file, a new file, an ignored file)", async () => {
  const r = repo();
  const { f } = forkOf(r, (cwd) => {
    put(cwd, "src/a.ts", "export const a = 2;\n"); // changed behind the tools' back
    return { rows: [writes(cwd, ".lanedeck/handoff.md", HANDOFF), writes(cwd, ".lanedeck/map.md", "# Work map\n> now: x\n"), writes(cwd, "src/new.ts", "x"), writes(cwd, ".env", "A=1"), done()] };
  });
  await f.start("demo-app", { sid: SID });
  const run = await until(f);
  assert.equal(run.state, "done");
  assert.deepEqual(run.unexpected.sort(), [".env", "src/a.ts", "src/new.ts"]);
  assert.ok(run.changed.includes(".lanedeck/map.md"));
  assert.ok(!run.unexpected.includes(".lanedeck/map.md"));
});

test("run: one at a time per project; a second start while one runs is refused", async () => {
  const r = repo();
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const fake = fakeSpawn(() => null); // hangs until we close it
  const f = createHandoffFork({
    projectFolder: () => ({ project: {}, folder: r }),
    sessionOf: async () => ({ id: SID, state: "idle", dir: projectDirName(path.resolve(r)) }),
    checks: async () => null,
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    spawn: (...a) => { const c = fake.spawn(...a); gate.then(() => c.emit("close", 0)); return c; },
    timeoutMs: 60e3,
  });
  await f.start("demo-app", { sid: SID });
  assert.equal(f.busy("demo-app"), true);
  await assert.rejects(f.start("demo-app", { sid: SID }), { code: "busy" });
  release();
  const run = await until(f);
  assert.equal(run.state, "failed");
  assert.equal(run.error, "no_handoff", "it ran but wrote nothing");
  await f.start("demo-app", { sid: SID }); // free again
  await until(f).catch(() => {});
});

test("run: a timeout ends only its own child and says so", async () => {
  const r = repo();
  const killed = [];
  const { f } = forkOf(r, () => null, { timeoutMs: 30, kill: (c) => { killed.push(c); setImmediate(() => c.emit("close", null)); } });
  await f.start("demo-app", { sid: SID });
  const run = await until(f);
  assert.equal(run.error, "timeout");
  assert.equal(killed.length, 1);
});

test("run: refused for a busy session, a session of another folder, an unknown one, an old CLI", async () => {
  const r = repo();
  await assert.rejects(forkOf(r, () => null, { state: "run" }).f.start("demo-app", { sid: SID }), { code: "not_idle" });
  await assert.rejects(forkOf(r, () => null, { dirName: "C--somewhere-else" }).f.start("demo-app", { sid: SID }), { code: "other_folder" });
  await assert.rejects(forkOf(r, () => null).f.start("demo-app", { sid: "22222222-2222-4333-8444-555555555555" }), { code: "unknown_session" });
  const old = forkOf(r, () => ({ rows: [], code: 1, stderr: "error: unknown option '--restricted'\n" }));
  await old.f.start("demo-app", { sid: SID });
  const run = await until(old.f);
  assert.deepEqual([run.state, run.error], ["failed", "cli_too_old"]);
});

test("routes: GET is local-only, POST needs the write guard and starts the fork", async () => {
  const r = repo();
  const fake = fakeSpawn((cwd) => ({ rows: [writes(cwd, ".lanedeck/handoff.md", HANDOFF), done()] }));
  const svc = createNewSession({
    sessionsOf: async () => [{ id: SID, name: "demo", state: "idle", lastAt: Date.now(), dir: projectDirName(path.resolve(r)), context: { tokens: 600000, coldCache: true } }],
    isLocal: (req) => req.local !== false,
    writeGuard: (req) => (req.csrfOk === false ? [403, "missing or wrong CSRF token"] : null),
    projectOf: () => ({ id: "demo-app", repoPath: r }),
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    forkOptions: { spawn: fake.spawn },
  });
  const call = (method, { body, local, csrfOk } = {}) => {
    const req = new EventEmitter();
    Object.assign(req, { method, headers: { "content-type": "application/json" }, local, csrfOk });
    const out = {};
    const p = svc.handle(req, { writeHead(s) { out.status = s; }, end(b) { out.body = JSON.parse(b); } }, new URL("http://127.0.0.1/api/session/handoff"), "demo-app");
    setImmediate(() => { if (body) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
    return p.then(() => out);
  };
  assert.deepEqual(await call("GET"), { status: 200, body: { run: null } });
  assert.equal((await call("GET", { local: false })).status, 403);
  assert.equal((await call("POST", { body: { sid: SID }, csrfOk: false })).status, 403);
  const s = await call("POST", { body: { sid: SID } });
  assert.equal(s.status, 200);
  assert.equal(s.body.run.state, "running");
  const run = await until(svc.fork);
  assert.equal(run.state, "done");
  assert.equal(run.checks.handoff, "ok", "the checks ran again and see the new handoff");
  assert.equal((await call("GET")).body.run.state, "done");
  assert.ok(ALLOWED_FILES.includes(run.changed[0]));
});

test("run: an API error of the fork (an expired login) is shown in the CLI's own words", async () => {
  const r = repo();
  const { f } = forkOf(r, () => ({ rows: [{ type: "system", subtype: "init", session_id: "fork-x" }, { type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: the login expired", total_cost_usd: 0, num_turns: 1 }] }));
  await f.start("demo-app", { sid: SID });
  const run = await until(f);
  assert.deepEqual([run.state, run.error, run.forkId], ["failed", "model_error", "fork-x"]);
  assert.match(run.detail, /Failed to authenticate/);
  assert.deepEqual(run.unexpected, []);
});
