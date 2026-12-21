// "Show terminal": process matching and the parent walk, with fixtures. No real process list, PowerShell, wmctrl or osascript here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { focusSession, isClaudeProcess, matchSession, windowOwner } from "../server/focus.mjs";
import { etimeMs, parsePs, parseWin } from "../server/focus-real.mjs";
import { focusAgent } from "../server/focus-agent.mjs";

const T0 = Date.parse("2026-11-27T10:00:00Z");
const P = (pid, ppid, name, extra = {}) => ({ pid, ppid, name, cmd: null, start: null, win: null, ...extra });
const SESSION = "5f0c1d2e-aaaa-bbbb-cccc-1234567890ab";
const CLI = "node C:\\Users\\x\\AppData\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";

// WindowsTerminal(100, window) -> pwsh(200) -> node claude cli(300); a second terminal: cmd(400, window) -> node claude(500)
const fixture = [
  P(100, 1, "WindowsTerminal.exe", { win: "264738" }),
  P(200, 100, "pwsh.exe"),
  P(300, 200, "node.exe", { cmd: CLI, start: T0 + 5e3 }),
  P(400, 1, "cmd.exe", { win: "99" }),
  P(500, 400, "node.exe", { cmd: CLI, start: T0 + 3600e3 }),
  P(600, 1, "node.exe", { cmd: "node C:\\Users\\x\\lanedeck\\server\\index.mjs", start: T0 }),
  P(700, 1, "claude.exe", { cmd: "claude.exe --type=renderer", start: T0 }),
];

test("isClaudeProcess: the CLI yes; other node scripts and electron helpers no", () => {
  assert.equal(isClaudeProcess(fixture[2]), true);
  assert.equal(isClaudeProcess(P(1, 0, "claude.exe", { cmd: "claude --resume x" })), true);
  assert.equal(isClaudeProcess(fixture[5]), false);
  assert.equal(isClaudeProcess(fixture[6]), false);
  assert.equal(isClaudeProcess(fixture[1]), false);
});

test("matchSession: by start time next to the transcript; the other terminal stays out", async () => {
  assert.equal((await matchSession(fixture, { sessionId: SESSION, startedAt: T0 }))?.pid, 300);
  assert.equal((await matchSession(fixture, { sessionId: SESSION, startedAt: T0 + 3600e3 + 1e3 }))?.pid, 500);
  assert.equal(await matchSession(fixture, { sessionId: SESSION, startedAt: T0 + 7200e3 }), null); // no process started then: the agent ended, or is elsewhere
});

test("matchSession: the session id on the command line wins over timing", async () => {
  const procs = [...fixture, P(800, 400, "node.exe", { cmd: `${CLI} --resume ${SESSION}`, start: T0 + 9e6 })];
  assert.equal((await matchSession(procs, { sessionId: SESSION, startedAt: T0 }))?.pid, 800);
});

test("matchSession: the working folder counts where the OS can tell it", async () => {
  const cwds = { 300: "/other", 500: "/work/app/" };
  const hit = await matchSession(fixture, { sessionId: SESSION, cwd: "/work/app", startedAt: null }, async (pid) => cwds[pid] ?? null);
  assert.equal(hit?.pid, 500);
});

test("windowOwner: walks up the parents to the first window, and survives loops and orphans", () => {
  assert.equal(windowOwner(fixture, 300)?.name, "WindowsTerminal.exe");
  assert.equal(windowOwner(fixture, 500)?.pid, 400);
  assert.equal(windowOwner(fixture, 600), null); // parent 1 is not in the list
  assert.equal(windowOwner([P(1, 2, "a"), P(2, 1, "b")], 1), null); // a parent loop ends
  assert.equal(windowOwner([P(7, 0, "x", { win: "5" })], 7)?.pid, 7); // the process itself may own it
});

test("focusSession: focuses the owner's window, never the claude process", async () => {
  const focused = [];
  const platform = { procs: async () => fixture, focus: async (p) => (focused.push(p.pid), true) };
  assert.deepEqual(await focusSession(platform, { sessionId: SESSION, startedAt: T0 }), { ok: true, pid: 300, window: "WindowsTerminal.exe" });
  assert.deepEqual(focused, [100]);
});

test("focusSession: reasons for a miss", async () => {
  const plat = (procs, focus = async () => true) => ({ procs: async () => procs, focus });
  assert.deepEqual(await focusSession(null, { sessionId: SESSION }), { ok: false, reason: "unsupported" });
  assert.deepEqual(await focusSession(plat(fixture), { sessionId: SESSION, startedAt: 1 }), { ok: false, reason: "no-process" });
  assert.deepEqual(await focusSession(plat([P(1, 0, "node.exe", { cmd: CLI, start: T0 })]), { sessionId: SESSION, startedAt: T0 }), { ok: false, reason: "no-window", live: true });
  assert.deepEqual(await focusSession(plat(fixture, async () => false), { sessionId: SESSION, startedAt: T0 }), { ok: false, reason: "failed", live: true, app: "WindowsTerminal.exe" });
  assert.deepEqual(await focusSession({ procs: async () => { throw new Error("x"); }, focus: async () => true }, { sessionId: SESSION }), { ok: false, reason: "failed" });
});

test("focusAgent: bad and unknown ids, and a miss carries what the page needs for `claude --resume`", async () => {
  const agents = async () => ({ agents: [{ id: "a1", session: SESSION, dir: "C--work-app" }] });
  const info = () => ({ cwd: "C:\\work\\app", startedAt: T0 });
  assert.equal((await focusAgent("../x", { agents, platform: null, info })).status, 400);
  assert.equal((await focusAgent("nope", { agents, platform: null, info })).status, 404);
  const miss = await focusAgent("a1", { agents, platform: { procs: async () => [], focus: async () => true }, info });
  assert.deepEqual(miss, { status: 200, body: { ok: false, reason: "no-process", sessionId: SESSION, cwd: "C:\\work\\app", live: false, app: null } });
  // a session still running is reported as live, with the program that owns its window (the page then offers no resume)
  const live = await focusAgent("a1", { agents, platform: { procs: async () => fixture, focus: async () => false }, info });
  assert.deepEqual(live.body, { ok: false, reason: "failed", sessionId: SESSION, cwd: "C:\\work\\app", live: true, app: "WindowsTerminal.exe" });
  const hit = await focusAgent("a1", { agents, platform: { procs: async () => fixture, focus: async () => true }, info });
  assert.deepEqual(hit, { status: 200, body: { ok: true, window: "WindowsTerminal.exe" } });
});

test("parsers: PowerShell JSON, ps rows, etime", () => {
  const w = parseWin(JSON.stringify([{ pid: 1, ppid: 0, name: "a.exe", cmd: null, start: 5, win: "77" }]));
  assert.deepEqual(w, [{ pid: 1, ppid: 0, name: "a.exe", cmd: null, start: 5, win: "77" }]);
  assert.equal(parseWin(JSON.stringify({ pid: 2, ppid: 1, name: "b" })).length, 1); // a single row is an object, not an array
  assert.equal(etimeMs("01:05"), 65e3);
  assert.equal(etimeMs("1-02:03:04"), ((26 * 60 + 3) * 60 + 4) * 1000);
  const rows = parsePs("  10     1       05:00 node            node /opt/claude-code/cli.js\n  11    10       00:10 bash            bash -lc secret-token\n", 1e6);
  assert.equal(rows[0].cmd, "node /opt/claude-code/cli.js");
  assert.equal(rows[0].start, 1e6 - 300e3);
  assert.equal(rows[1].cmd, null); // command lines of other programs are never kept
});
