// "New session" (#125): the checks against temp git repos (clean, dirty, unpushed, no upstream, stale handoff, missing sections,
// a fake secret), the handoff parser and the secret scan, the launch command of each OS (a pure builder), and the routes with a
// stubbed launch: nothing here ever starts Claude Desktop or a terminal. No servers, timers or child processes are left behind.
//   node --test tests/newsession.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-newsession-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG = path.join(tmp, "config.json");
fs.writeFileSync(CONFIG, JSON.stringify({ projects: [{ id: "demo-app", name: "demo-app", repoPath: tmp }] }));
process.env.LANEDECK_CONFIG = CONFIG;

const { FIRST_MESSAGE, FRESH_MARGIN_MS, buildChecks, launchAllowed, launchCommand, modeOf, parseHandoff, secretLines, shWord, span } = await import("../server/session/logic.mjs");
const { createNewSession, gitFacts, readHandoff, startDetached } = await import("../server/session/newsession.mjs");
const { setupStatus } = await import("../server/setup.mjs");
const { checkSettings } = await import("../server/config.mjs");

let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d); return d; };
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const put = (r, rel, text) => { const p = path.join(r, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const HANDOFF = "<!-- lanedeck protocol: 1 -->\n# Handoff\nWritten: 2026-12-22 14:05\n\n## Decisions\n- Reset links live 1 hour.\n\n## Pitfalls\n- The sandbox drops attachments.\n\n## How to verify\n- `npm test`\n";
/** A repo with one commit, the rules block in CLAUDE.md, a handoff, pushed to a bare "origin" (upstream set). */
function repo({ push = true, handoff = HANDOFF } = {}) {
  const r = dir();
  g(r, "init", "-q", "-b", "demo");
  put(r, ".gitignore", ".lanedeck/inbox/\n.lanedeck/handoff.md\n");
  put(r, "CLAUDE.md", "# Demo\n\n<!-- lanedeck:start -->\nrules\n<!-- lanedeck:end -->\n");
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
const rulesOf = (r) => ({ files: setupStatus(r, "en").instructions.map((f) => ({ name: f.name, hasBlock: f.hasBlock })) });
async function checksOf(r, session = { state: "idle", lastAt: Date.now() }, now = Date.now()) {
  return buildChecks({ session, git: await gitFacts(r), rules: rulesOf(r), handoff: readHandoff(r), now });
}
const byId = (res) => Object.fromEntries(res.checks.map((c) => [c.id, c]));

// ---------- pure parts ----------
test("parseHandoff: Written line, known sections in order, the missing ones", () => {
  const p = parseHandoff(HANDOFF);
  assert.equal(p.written, "2026-12-22 14:05");
  assert.deepEqual(p.sections, ["Decisions", "Pitfalls", "How to verify"]);
  assert.deepEqual(p.missing, ["Open questions"]);
  assert.deepEqual(parseHandoff("# Handoff\n\n## notes\nx\n"), { written: null, sections: [], missing: ["Decisions", "Pitfalls", "How to verify", "Open questions"], other: 1 });
  assert.deepEqual(parseHandoff("## open QUESTIONS\r\n").sections, ["Open questions"]);
});

test("secretLines: reports the line numbers of secret-looking text, never the value", () => {
  const text = [
    "# Handoff",
    "- Name the env var STRIPE_KEY, never its value.", // a name only: fine
    "- token: ghp_" + "a".repeat(36), // 3: a GitHub token
    "- password = hunter2hunter2", // 4: key = value
    "- api_key: ${API_KEY}", // a reference: fine
    "- db at postgres://app:s3cretpw@localhost/db", // 6: credentials in a URL
    "- the token is rotated every month", // words: fine
    "- AKIA" + "ABCDEFGHIJKLMNOP", // 8: an access key id
    "-----BEGIN RSA PRIVATE KEY-----", // 9
    "- STRIPE_KEY=sk_live_" + "x1".repeat(12), // 10
  ].join("\n");
  const lines = secretLines(text);
  assert.deepEqual(lines, [3, 4, 6, 8, 9, 10]);
  assert.deepEqual(secretLines(HANDOFF), []);
  assert.equal(secretLines(Array(80).fill("password=abc123def456").join("\n")).length, 50, "capped");
});

test("span: short, language-neutral durations", () => {
  assert.deepEqual([span(5e3), span(12 * 60e3), span(3 * 3600e3 + 5 * 60e3), span(50 * 3600e3)], ["5s", "12m", "3h 05m", "2d 2h"]);
});

test("buildChecks: the session state, no repository, no rules block", () => {
  const h = { exists: true, mtimeMs: 1000, text: HANDOFF };
  const at = (state) => byId(buildChecks({ session: { state, lastAt: 1000 }, git: null, rules: { files: [] }, handoff: h, now: 2000 }));
  assert.equal(at("run").idle.status, "fail");
  assert.equal(at("wait").idle.status, "warn");
  assert.equal(at("idle").idle.status, "ok");
  assert.equal(byId(buildChecks({ session: null, git: null, rules: { files: [] }, handoff: h })).idle.key, "ns.check.idle.unknown");
  const c = at("idle");
  assert.equal(c.dirty.key, "ns.check.git.none");
  assert.equal(c.rules.status, "warn");
  assert.equal(c.handoff.status, "ok");
});

test("buildChecks: an unsafe handoff (a link) is never read and counts as missing", () => {
  const r = buildChecks({ session: { state: "idle", lastAt: 1 }, git: null, rules: { files: [] }, handoff: { exists: false, unsafe: true } });
  assert.equal(r.handoff, "missing");
  assert.equal(byId(r).handoff.key, "ns.check.handoff.unsafe");
  assert.equal(byId(r).secrets, undefined);
});

// ---------- against temp git repos ----------
test("checks: a clean, pushed repo with a current handoff is all ok", async () => {
  const r = repo();
  const res = await checksOf(r);
  assert.equal(res.handoff, "ok");
  for (const c of res.checks) assert.equal(c.status, "ok", `${c.id}: ${c.key}`);
  assert.deepEqual(res.checks.map((c) => c.id), ["idle", "dirty", "pushed", "rules", "handoff", "sections", "secrets"]);
  assert.equal(byId(res).rules.vars.files, "CLAUDE.md");
  assert.equal(byId(res).sections.vars.n, 3);
});

test("checks: uncommitted changes are counted (the git-ignored handoff is not)", async () => {
  const r = repo();
  put(r, "a.txt", "changed");
  put(r, "new1.txt", "x"); put(r, "new2.txt", "y");
  const c = byId(await checksOf(r));
  assert.equal(c.dirty.status, "warn");
  assert.equal(c.dirty.vars.n, 3);
});

test("checks: commits not pushed, and a branch with no upstream", async () => {
  const r = repo();
  put(r, "b.txt", "2"); g(r, "add", "."); g(r, "commit", "-q", "-m", "second");
  put(r, "c.txt", "3"); g(r, "add", "."); g(r, "commit", "-q", "-m", "third");
  const c = byId(await checksOf(r));
  assert.equal(c.pushed.status, "warn");
  assert.equal(c.pushed.key, "ns.check.pushed.ahead");
  assert.equal(c.pushed.vars.n, 2);
  assert.equal(c.pushed.vars.upstream, "origin/demo");

  const solo = repo({ push: false });
  const d = byId(await checksOf(solo));
  assert.equal(d.pushed.key, "ns.check.pushed.noUpstream");
  assert.equal(d.pushed.vars.branch, "demo");
});

test("checks: a stale handoff says how old it is; one written just before the last activity is current", async () => {
  const r = repo();
  const p = path.join(r, ".lanedeck", "handoff.md");
  const now = Date.now();
  const old = new Date(now - 3 * 3600e3);
  fs.utimesSync(p, old, old);
  const res = await checksOf(r, { state: "idle", lastAt: now - 60e3 }, now);
  assert.equal(res.handoff, "stale");
  const c = byId(res).handoff;
  assert.equal(c.status, "fail");
  assert.equal(c.vars.age, "3h 00m");
  assert.equal(c.vars.gap, "2h 59m");
  // written a few minutes before the session's last write: still current
  const near = new Date(now - FRESH_MARGIN_MS / 2);
  fs.utimesSync(p, near, near);
  assert.equal((await checksOf(r, { state: "idle", lastAt: now }, now)).handoff, "ok");
});

test("checks: a missing handoff, missing sections and no Written line", async () => {
  const none = repo({ handoff: null });
  const res = await checksOf(none);
  assert.equal(res.handoff, "missing");
  assert.equal(byId(res).handoff.status, "fail");
  assert.equal(byId(res).sections, undefined);

  const bare = repo({ handoff: "# Handoff\nWritten: 2026-12-22 09:00\n\nsome notes\n" });
  assert.equal(byId(await checksOf(bare)).sections.key, "ns.check.sections.empty");
  const noDate = repo({ handoff: "# Handoff\n\n## Decisions\n- x\n" });
  assert.equal(byId(await checksOf(noDate)).sections.key, "ns.check.sections.noWritten");
});

test("checks: a fake secret in the handoff gives its line number only", async () => {
  const fake = "ghp_" + "Z9".repeat(18);
  const r = repo({ handoff: HANDOFF + "\n## Open questions\n- The bot token " + fake + " was pasted here\n" });
  const c = byId(await checksOf(r)).secrets;
  assert.equal(c.status, "fail");
  assert.equal(c.vars.lines, "15");
  assert.ok(!JSON.stringify(c).includes(fake), "the value never leaves the scan");
});

test("checks: a handoff that is a symlink is not followed", { skip: process.platform === "win32" && "symlinks need extra rights on Windows" }, async () => {
  const r = repo({ handoff: null });
  const outside = path.join(dir(), "secret.md");
  fs.writeFileSync(outside, HANDOFF);
  fs.mkdirSync(path.join(r, ".lanedeck"), { recursive: true }); // no handoff, so the folder is not there yet
  fs.symlinkSync(outside, path.join(r, ".lanedeck", "handoff.md"));
  assert.deepEqual(readHandoff(r), { exists: false, unsafe: true });
});

// ---------- the launch command ----------
const CLAUDE = { file: "/usr/local/bin/claude", pre: [] };
test("launchCommand: Desktop is `claude --desktop` in the folder; on macOS inside `script` (a pseudo-terminal)", () => {
  const c = launchCommand({ mode: "desktop", platform: "linux", claude: CLAUDE, cwd: "/work/demo-app" });
  assert.deepEqual(c, { file: "/usr/local/bin/claude", args: ["--desktop"], cwd: "/work/demo-app", windowsHide: true });
  // macOS (not tried on a real Mac): BSD `script -q /dev/null <cmd...>` gives --desktop the terminal it wants
  const id = "99999999-8888-4777-8666-555555555555";
  const mac = launchCommand({ mode: "desktop", platform: "darwin", claude: CLAUDE, cwd: "/work/demo app", args: ["--desktop", "--resume", id] });
  assert.deepEqual(mac, { file: "script", args: ["-q", "/dev/null", "/usr/local/bin/claude", "--desktop", "--resume", id], cwd: "/work/demo app", windowsHide: true });
  assert.deepEqual(launchCommand({ mode: "desktop", platform: "darwin", claude: { file: "/usr/local/bin/node", pre: ["/x/cli.js"] }, cwd: "/w" }).args,
    ["-q", "/dev/null", "/usr/local/bin/node", "/x/cli.js", "--desktop"]);
  const js = launchCommand({ mode: "desktop", platform: "linux", claude: { file: "node", pre: ["/x/cli.js"] }, cwd: "/w" });
  assert.deepEqual(js.args, ["/x/cli.js", "--desktop"]);
  assert.throws(() => launchCommand({ mode: "desktop", platform: "linux", claude: null, cwd: "/w" }), { code: "cli_missing" });
  assert.throws(() => launchCommand({ mode: "desktop", platform: "linux", claude: CLAUDE, cwd: "" }), { code: "no_folder" });
});

test("launchCommand: Windows Desktop goes through cmd.exe /d /s /c with the paths quoted (#133: started directly it exits 1)", () => {
  const exe = { file: "C:\\Users\\Demo User\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", pre: [] };
  const comspec = "C:\\Windows\\system32\\cmd.exe";
  const id = "99999999-8888-4777-8666-555555555555";
  const resume = launchCommand({ mode: "desktop", platform: "win32", claude: exe, cwd: "C:\\work\\demo", comspec, args: ["--desktop", "--resume", id] });
  assert.deepEqual(resume, {
    file: comspec, args: ["/d", "/s", "/c", `""${exe.file}" --desktop --resume ${id}"`], cwd: "C:\\work\\demo", windowsHide: true, windowsVerbatimArguments: true,
  });
  const folder = launchCommand({ mode: "desktop", platform: "win32", claude: exe, cwd: "C:\\work\\demo", comspec });
  assert.deepEqual(folder.args, ["/d", "/s", "/c", `""${exe.file}" --desktop"`]);
  assert.equal(folder.windowsVerbatimArguments, true);
  // a script CLI: node and the script, both quoted
  const js = launchCommand({ mode: "desktop", platform: "win32", claude: { file: "C:\\Program Files\\nodejs\\node.exe", pre: ["C:\\x\\cli.js"] }, cwd: "C:\\w", comspec });
  assert.equal(js.args[3], '""C:\\Program Files\\nodejs\\node.exe" "C:\\x\\cli.js" --desktop"');
  // nothing cmd would read inside quotes, in a path or a flag
  for (const file of ['C:\\a"b\\claude.exe', "C:\\100%\\claude.exe", "C:\\a&b\\claude.exe", "C:\\a^b\\claude.exe"]) {
    assert.throws(() => launchCommand({ mode: "desktop", platform: "win32", claude: { file, pre: [] }, cwd: "C:\\w" }), { code: "cli_path_unsafe" });
  }
  for (const bad of ["x&calc", 'a"b', "a b", "%PATH%"]) {
    assert.throws(() => launchCommand({ mode: "desktop", platform: "win32", claude: exe, cwd: "C:\\w", args: ["--desktop", "--resume", bad] }), { code: "cli_path_unsafe" });
  }
});

test("launchCommand: the Windows Desktop line reaches the CLI word for word through a real cmd.exe", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ld-cmd-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const script = path.join(d, "fake claude.mjs"); // a space in the path, like "Program Files"
  const out = path.join(d, "argv.json");
  fs.writeFileSync(script, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`);
  const id = "99999999-8888-4777-8666-555555555555";
  const cmd = launchCommand({ mode: "desktop", platform: "win32", claude: { file: process.execPath, pre: [script] }, cwd: d, comspec: process.env.ComSpec || "cmd.exe", args: ["--desktop", "--resume", id] });
  assert.deepEqual(await startDetached(cmd, { earlyMs: 15000 }), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), ["--desktop", "--resume", id]);
});

test("launchCommand: Windows terminal is wt when present, else cmd start; ';' is escaped for wt", () => {
  const exe = { file: "C:\\Users\\alice\\.local\\bin\\claude.exe", pre: [] };
  const wt = launchCommand({ mode: "terminal", platform: "win32", claude: exe, cwd: "C:\\work\\demo app", hasWt: true, message: "a; b" });
  assert.deepEqual(wt, { file: "wt.exe", args: ["-w", "new", "-d", "C:\\work\\demo app", exe.file, "a\\; b"], cwd: "C:\\work\\demo app", windowsHide: false });
  const cmd = launchCommand({ mode: "terminal", platform: "win32", claude: exe, cwd: "C:\\work\\demo", hasWt: false, comspec: "C:\\Windows\\system32\\cmd.exe" });
  assert.deepEqual(cmd.args, ["/d", "/c", "start", "", "/D", "C:\\work\\demo", exe.file, FIRST_MESSAGE]);
  assert.equal(cmd.file, "C:\\Windows\\system32\\cmd.exe");
  for (const bad of ["a & calc", "50% off", 'say "hi"', "a | b", "x\ny"]) {
    assert.throws(() => launchCommand({ mode: "terminal", platform: "win32", claude: exe, cwd: "C:\\w", message: bad }), { code: "unsafe_for_cmd" });
  }
  assert.throws(() => launchCommand({ mode: "terminal", platform: "win32", claude: exe, cwd: "C:\\a&b" }), { code: "unsafe_for_cmd" });
});

test("launchCommand: macOS asks Terminal through osascript with every word quoted", () => {
  const c = launchCommand({ mode: "terminal", platform: "darwin", claude: CLAUDE, cwd: "/Users/bob/it's \"here\"" });
  assert.equal(c.file, "osascript");
  assert.equal(c.args[0], "-e");
  const line = `cd ${shWord("/Users/bob/it's \"here\"")} && ${shWord(CLAUDE.file)} ${shWord(FIRST_MESSAGE)}`;
  assert.equal(c.args[1], `tell application "Terminal" to do script "${line.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  assert.deepEqual(c.args.slice(2), ["-e", 'tell application "Terminal" to activate']);
  assert.equal(shWord("what's"), "'what'\\''s'");
});

test("launchCommand: Linux runs x-terminal-emulator -e claude <message> in the folder", () => {
  const c = launchCommand({ mode: "terminal", platform: "linux", claude: CLAUDE, cwd: "/home/alice/demo-app" });
  assert.deepEqual(c, { file: "x-terminal-emulator", args: ["-e", CLAUDE.file, FIRST_MESSAGE], cwd: "/home/alice/demo-app", windowsHide: false });
});

test("modeOf and launchAllowed", () => {
  assert.equal(modeOf({ context: { newSession: "terminal" } }), "terminal");
  assert.equal(modeOf({ context: {} }), "desktop");
  assert.equal(launchAllowed(null, 0), true);
  assert.equal(launchAllowed(1000, 5999), false);
  assert.equal(launchAllowed(1000, 6000), true);
});

test("config: context.newSession is desktop by default and validated", () => {
  const ok = checkSettings({ projects: [{ id: "demo-app", name: "demo-app" }] });
  assert.equal(ok.settings.context.newSession, "desktop");
  assert.equal(checkSettings({ context: { newSession: "terminal" } }).ok, true);
  const bad = checkSettings({ context: { newSession: "browser" } });
  assert.equal(bad.ok, false);
  assert.equal(bad.key, "context.newSession");
});

// ---------- startDetached with a fake child ----------
function fakeSpawn(behave) {
  const calls = [];
  const spawn = (file, args, opts, onError) => {
    const c = new EventEmitter();
    c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
    c.unref = () => { c.unrefed = true; };
    calls.push({ file, args, opts, child: c });
    setImmediate(() => behave(c, onError));
    return c;
  };
  return { spawn, calls };
}
test("startDetached: started, missing, and an early error exit", async (t) => {
  // startDetached unrefs its timer and the fake child holds nothing: keep the loop alive, or the runner ends the file early
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const run = fakeSpawn(() => {});
  assert.deepEqual(await startDetached({ file: "claude", args: ["--desktop"], cwd: tmp, windowsHide: true }, { spawn: run.spawn, earlyMs: 20 }), { ok: true });
  assert.equal(run.calls[0].opts.detached, true);
  assert.equal(run.calls[0].child.unrefed, true);
  // #133: `claude --desktop` refuses redirected output and exits 1 when not detached. Both Desktop launches (the session's
  // `--desktop --resume <id>` and the folder's `--desktop`) start detached with stdin and stdout ignored, stderr read for the error
  const resume = fakeSpawn(() => {});
  const id = "99999999-8888-4777-8666-555555555555";
  for (const args of [["--desktop", "--resume", id], ["--desktop"]]) {
    assert.deepEqual(await startDetached({ file: "claude", args, cwd: tmp, windowsHide: true }, { spawn: resume.spawn, earlyMs: 20 }), { ok: true });
    const { opts, args: got } = resume.calls.at(-1);
    assert.deepEqual(got, args);
    assert.deepEqual([opts.detached, opts.stdio, opts.windowsHide, opts.cwd, opts.shell], [true, ["ignore", "ignore", "pipe"], true, tmp, undefined]);
  }
  const gone = fakeSpawn((c, onError) => onError(Object.assign(new Error("x"), { code: "ENOENT" })));
  assert.deepEqual(await startDetached({ file: "nope", args: [], cwd: tmp }, { spawn: gone.spawn, earlyMs: 1000 }), { ok: false, error: "not_found" });
  const died = fakeSpawn((c) => { c.stderr.emit("data", "unknown option --desktop\n"); c.emit("exit", 1); });
  assert.deepEqual(await startDetached({ file: "claude", args: [], cwd: tmp }, { spawn: died.spawn, earlyMs: 1000 }), { ok: false, error: "exited", detail: "unknown option --desktop" });
  const fine = fakeSpawn((c) => c.emit("exit", 0));
  assert.deepEqual(await startDetached({ file: "claude", args: [], cwd: tmp }, { spawn: fine.spawn, earlyMs: 1000 }), { ok: true });
});

// ---------- the routes, with a stubbed launch ----------
const SID = "11111111-2222-4333-8444-555555555555";
function service(repoPath, { found = true, start } = {}) {
  const launches = [];
  let clock = 1_000_000;
  const svc = createNewSession({
    sessionsOf: async () => [{ id: SID, name: "demo session", state: "idle", lastAt: Date.now(), context: { tokens: 412000, coldCache: true } }],
    isLocal: (req) => req.local !== false,
    writeGuard: (req) => (req.csrfOk === false ? [403, "missing or wrong CSRF token"] : null),
    projectOf: (pid) => (pid === "demo-app" ? { id: "demo-app", repoPath } : null),
    start: start ?? (async (cmd) => { launches.push(cmd); return { ok: true }; }),
    claude: () => ({ cmd: found ? { file: "/opt/claude", pre: [] } : null, found }),
    wt: async () => false,
    platform: () => "linux",
    now: () => clock,
    chain: () => path.join(tmp, "new-sessions.json"),
  });
  return { svc, launches, tick: (ms) => { clock += ms; } };
}
/** A fake request/response pair for handle(). */
function call(svc, method, url, { body, local, csrfOk, type = "application/json" } = {}) {
  const req = new EventEmitter();
  Object.assign(req, { method, headers: { "content-type": type }, local, csrfOk });
  const out = { status: 0, body: null };
  const res = { writeHead(s) { out.status = s; }, end(b) { out.body = JSON.parse(b); } };
  const p = svc.handle(req, res, new URL(url, "http://127.0.0.1"), "demo-app");
  setImmediate(() => { if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  return p.then((handled) => ({ handled, ...out }));
}

test("routes: checks are local-only and report; open launches once per 5 s with the folder from the config", async () => {
  const r = repo();
  const { svc, launches, tick } = service(r);
  assert.equal((await call(svc, "GET", "/api/other")).handled, false);
  const c = await call(svc, "GET", `/api/session/checks?sid=${SID}`);
  assert.equal(c.status, 200);
  assert.equal(c.body.handoff, "ok");
  assert.equal(c.body.firstMessage, FIRST_MESSAGE);
  assert.equal(c.body.mode, "desktop");
  assert.equal(c.body.cli.found, true);
  assert.equal(c.body.cli.auth.state, "unknown", "no auth cache given: never blocks");
  assert.equal(c.body.session.tokens, 412000);
  assert.equal((await call(svc, "GET", `/api/session/checks?sid=${SID}`, { local: false })).status, 403);
  assert.equal((await call(svc, "GET", "/api/session/checks?sid=nope")).body.error, "bad_session");
  assert.equal((await call(svc, "POST", "/api/session/checks")).status, 405);

  assert.equal((await call(svc, "GET", "/api/session/open")).status, 405, "POST only");
  assert.equal((await call(svc, "POST", "/api/session/open", { body: { sid: SID }, csrfOk: false })).status, 403);
  assert.equal((await call(svc, "POST", "/api/session/open", { body: { sid: SID }, type: "text/plain" })).status, 415);
  // a folder in the body is ignored: the config's repoPath is used
  const o = await call(svc, "POST", "/api/session/open", { body: { sid: SID, cwd: "/somewhere/else", folder: "/x" } });
  assert.deepEqual([o.status, o.body], [200, { ok: true, mode: "desktop" }]);
  assert.deepEqual(launches, [{ file: "/opt/claude", args: ["--desktop"], cwd: r, windowsHide: true }]);
  const again = await call(svc, "POST", "/api/session/open", { body: { sid: SID } });
  assert.deepEqual([again.status, again.body.error], [429, "too_soon"]);
  tick(5000);
  assert.equal((await call(svc, "POST", "/api/session/open", { body: { sid: SID } })).status, 200);
  assert.equal(launches.length, 2);
  const chain = JSON.parse(fs.readFileSync(path.join(tmp, "new-sessions.json"), "utf8"));
  assert.equal(chain.launches.length, 2);
  assert.deepEqual(Object.keys(chain.launches[0]).sort(), ["at", "from", "mode", "project"]);
  assert.equal(chain.launches[0].from, SID);
});

test("routes: no CLI, a failed launch, an unknown project", async () => {
  const r = repo();
  const none = service(r, { found: false });
  assert.equal((await call(none.svc, "GET", `/api/session/checks?sid=${SID}`)).body.cli.found, false);
  const o = await call(none.svc, "POST", "/api/session/open", { body: { sid: SID } });
  assert.deepEqual([o.status, o.body.error], [409, "cli_missing"]);
  assert.equal(none.launches.length, 0);

  const bad = service(r, { start: async () => ({ ok: false, error: "exited", detail: "boom" }) });
  const f = await call(bad.svc, "POST", "/api/session/open", { body: { sid: SID } });
  assert.deepEqual([f.status, f.body], [502, { error: "launch_exited", detail: "boom" }]);

  const { svc } = service(r);
  const req = new EventEmitter(); Object.assign(req, { method: "GET", headers: {} });
  const out = {};
  await svc.handle(req, { writeHead(s) { out.s = s; }, end(b) { out.b = JSON.parse(b); } }, new URL(`http://x/api/session/checks?sid=${SID}`), "nope");
  assert.deepEqual([out.s, out.b.error], [404, "unknown_project"]);
});
