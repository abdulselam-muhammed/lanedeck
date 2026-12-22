// The agents board: the five states, the worked time, the toast transitions, and what judgeRows reads of a question / permission wait.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardFamilies, boardState, familyTree, span, transitions, treeRows, treeSize, treeWidth, workedMs } from "../src/lib/board.mjs";
import { judgeRows, liveAgents } from "../server/inbox.mjs";
import { placeholderSessions } from "../server/context.mjs";

const T = "2026-11-27T10:00:00.000Z";
const assistant = (blocks, stop_reason = "tool_use") => ({ type: "assistant", timestamp: T, message: { content: blocks, stop_reason } });
const user = (content) => ({ type: "user", timestamp: T, message: { content } });
const use = (name, id, input = {}) => ({ type: "tool_use", name, id, input });
const result = (id) => user([{ type: "tool_result", tool_use_id: id, content: "ok" }]);
const NOW = 1_000_000;

test("boardState: working, waiting for a subagent, idle, done, stopped", () => {
  assert.equal(boardState({ state: "run" }, NOW), "working");
  assert.equal(boardState({ state: "wait" }, NOW), "working");
  assert.equal(boardState({ state: "idle" }, NOW), "prompt");
  assert.equal(boardState({ state: "done", handbacks: 1 }, NOW), "done");
  assert.equal(boardState({ state: "stopped" }, NOW), "done");
});

test("boardState: a turn that ended with nothing handed back waits for your prompt", () => {
  assert.equal(boardState({ state: "done", endedTurn: true, handbacks: 0 }, NOW), "prompt");
  assert.equal(boardState({ state: "done", endedTurn: true, handbacks: 2 }, NOW), "done");
});

test("boardState: a question needs you at once; a pending edit only once it sat long enough", () => {
  assert.equal(boardState({ state: "run", asking: true }, NOW), "needs");
  assert.equal(boardState({ state: "run", permissionTool: "Edit", lastAt: NOW - 3e3 }, NOW), "working");
  assert.equal(boardState({ state: "run", permissionTool: "Edit", lastAt: NOW - 30e3 }, NOW), "needs");
  assert.equal(boardState({ state: "done", asking: true, handbacks: 1 }, NOW), "done"); // a finished agent never needs you
});

test("span is short and never negative", () => {
  assert.equal(span(-5), "0s");
  assert.equal(span(42e3), "42s");
  assert.equal(span(3 * 60e3), "3m");
  assert.equal(span(65 * 60e3), "1h 05m");
  assert.equal(span(52 * 3600e3), "2d 4h");
});

test("workedMs: a finished agent stops at its last write, a working one runs to now", () => {
  const a = { startedAt: 1000, lastAt: 181000 };
  assert.equal(workedMs(a, "done", 999999), 180000);
  assert.equal(workedMs(a, "working", 301000), 300000);
});

test("transitions: nothing on first sight, one event per move to done / needs", () => {
  const a = (id, state, extra = {}) => ({ id, state, lastAt: NOW, ...extra });
  const first = transitions(null, [a("a", "done", { handbacks: 1 }), a("b", "run")], NOW);
  assert.deepEqual(first.fire, []); // page load: old states are not news
  const second = transitions(first.next, [a("a", "done", { handbacks: 1 }), a("b", "done", { handbacks: 1 }), a("c", "run")], NOW);
  assert.deepEqual(second.fire.map((f) => [f.agent.id, f.state]), [["b", "done"]]); // c is new: not announced
  const third = transitions(second.next, [a("b", "done", { handbacks: 1 }), a("c", "run", { asking: true })], NOW);
  assert.deepEqual(third.fire.map((f) => [f.agent.id, f.state]), [["c", "needs"]]);
  assert.deepEqual(transitions(third.next, [a("c", "run", { asking: true })], NOW).fire, []); // deduped: same state again
});

test("judgeRows: an unanswered AskUserQuestion is asking; once answered it is not", () => {
  const ask = assistant([use("AskUserQuestion", "q1", { question: "A or B?" })]);
  assert.equal(judgeRows([ask]).asking, true);
  assert.equal(judgeRows([ask, result("q1")]).asking, false);
});

test("judgeRows: a pending edit is a permission wait, a pending Bash is not guessed", () => {
  assert.equal(judgeRows([assistant([use("Edit", "e1", { file_path: "/w/a.ts" })])]).permissionTool, "Edit");
  assert.equal(judgeRows([assistant([use("Bash", "b1", { command: "npm test" })])]).permissionTool, null);
  assert.equal(judgeRows([assistant([use("Edit", "e1")]), result("e1")]).permissionTool, null);
});

test("workedMs counts from the first start (bornAt) when startedAt moved to the end", () => {
  const a = { bornAt: 1000, startedAt: 299000, lastAt: 300000 };
  assert.equal(workedMs(a, "done", 999999), 299000);
  assert.equal(workedMs({ startedAt: 1000, lastAt: 61000 }, "done"), 60000);
});

// ---- the board's families: a main session over the subagents it started
const S = (id, o = {}) => ({ id, project: "p1", kind: "session", state: "idle", startedAt: 0, lastAt: NOW - 60e3, ...o });
const A = (id, session, o = {}) => ({ id, project: "p1", session, name: id, state: "done", handbacks: 1, startedAt: 0, lastAt: NOW - 60e3, ...o });

test("boardFamilies: subagents go under their session; the ones of an unlisted session go under one unknown session", () => {
  const g = boardFamilies([S("s1"), S("s2")], [A("a1", "s1"), A("a2", "s1"), A("a3", "gone"), A("a4", null, { lastAt: NOW - 5e3 })], { now: NOW });
  assert.equal(g.length, 1);
  assert.equal("orphans" in g[0], false); // no strip of loose cards any more: every subagent is in a family
  const byId = Object.fromEntries(g[0].families.map((f) => [f.a.id, f]));
  assert.deepEqual(byId.s1.kids.map((k) => k.a.id).sort(), ["a1", "a2"]);
  assert.equal(byId.s1.total, 2);
  assert.deepEqual(byId.s2.kids, []); // a session with no subagents still shows with no filter
  const u = byId["unknown:p1"];
  assert.equal(u.a.placeholder, "unknown");
  assert.equal(u.a.kind, "session");
  assert.deepEqual(u.kids.map((k) => k.a.id).sort(), ["a3", "a4"]);
  assert.equal(u.total, 2);
  assert.equal(u.a.lastAt, NOW - 5e3); // its newest subagent's
  assert.equal(u.a.context, null); // no gauge
});

test("boardFamilies: one unknown session per project, never shown on its own", () => {
  const agents = [A("a1", null), A("a2", "gone"), A("b1", null, { project: "p2" }), A("b2", "gone2", { project: "p2", state: "run" })];
  const g = boardFamilies([], agents, { now: NOW });
  assert.deepEqual(g.map((x) => [x.project, x.families.map((f) => [f.a.id, f.kids.length])]).sort(), [["p1", [["unknown:p1", 2]]], ["p2", [["unknown:p2", 2]]]]);
  const [w] = boardFamilies([], agents, { now: NOW, chip: "working" }); // only p2 has a working one
  assert.deepEqual([w.project, w.families.map((f) => [f.a.id, f.kids.map((k) => k.a.id), f.total])], ["p2", [["unknown:p2", ["b2"], 2]]]);
  assert.deepEqual(boardFamilies([], agents, { now: NOW, chip: "prompt" }), []); // its own "idle" is not a match
  assert.deepEqual(boardFamilies([], agents, { now: NOW, match: () => false }), []);
});

test("boardFamilies: an older session placeholder from the server holds its family, and never matches on its own", () => {
  const older = S("s9", { placeholder: "older", name: "s9", lastAt: NOW - 30e3 });
  const agents = [A("a1", "s9"), A("a2", "s9", { state: "run", lastAt: NOW - 1e3 })];
  const [g] = boardFamilies([S("s1"), older], agents, { now: NOW });
  assert.deepEqual(g.families.map((f) => [f.a.id, f.kids.map((k) => k.a.id)]), [["s9", ["a2", "a1"]], ["s1", []]]);
  const [p] = boardFamilies([S("s1"), older], agents, { now: NOW, chip: "prompt" });
  assert.deepEqual(p.families.map((f) => f.a.id), ["s1"]); // s1 is idle itself; the placeholder has no state to match
  assert.deepEqual(boardFamilies([older], agents, { now: NOW, chip: "needs" }), []);
});

test("boardFamilies: the chip counts and the families cover every subagent exactly once", () => {
  const agents = [A("a1", "s1"), A("a2", "s9"), A("a3", null, { state: "run" }), A("a4", "zz", { project: "p2" })];
  const g = boardFamilies([S("s1"), S("s9", { placeholder: "older" })], agents, { now: NOW });
  const ids = g.flatMap((x) => x.families.flatMap((f) => f.kids.map((k) => k.a.id))).sort();
  assert.deepEqual(ids, ["a1", "a2", "a3", "a4"]);
});

test("boardFamilies: inside a family needs you, then working, then the newest start", () => {
  const kids = [
    A("old-done", "s1", { startedAt: 1 }),
    A("new-done", "s1", { startedAt: 5 }),
    A("run", "s1", { state: "run", startedAt: 2 }),
    A("ask", "s1", { state: "run", asking: true, startedAt: 0 }),
  ];
  const [g] = boardFamilies([S("s1")], kids, { now: NOW });
  assert.deepEqual(g.families[0].kids.map((k) => k.a.id), ["ask", "run", "new-done", "old-done"]);
});

test("boardFamilies: families with an agent that needs you or works come first, then the most recent", () => {
  const sessions = [S("quiet", { lastAt: NOW - 1e3 }), S("busy", { lastAt: NOW - 9e5 }), S("asks", { lastAt: NOW - 9e6 })];
  const agents = [A("b1", "busy", { state: "run", lastAt: NOW - 8e5 }), A("q1", "quiet"), A("x1", "asks", { state: "run", asking: true, lastAt: NOW - 9e6 })];
  const [g] = boardFamilies(sessions, agents, { now: NOW });
  assert.deepEqual(g.families.map((f) => f.a.id), ["asks", "busy", "quiet"]);
});

test("boardFamilies: a filter keeps a session only for a matching subagent or when the session matches itself", () => {
  const sessions = [S("s1"), S("s2"), S("s3", { state: "run" })];
  const agents = [A("a1", "s1", { state: "run", asking: true }), A("a2", "s1"), A("a3", "s2")];
  const [g] = boardFamilies(sessions, agents, { now: NOW, chip: "needs" });
  assert.deepEqual(g.families.map((f) => [f.a.id, f.kids.map((k) => k.a.id)]), [["s1", ["a1"]]]);
  const [w] = boardFamilies(sessions, agents, { now: NOW, chip: "working" });
  assert.deepEqual(w.families.map((f) => [f.a.id, f.hit, f.kids.length]), [["s3", true, 0]]);
  const [p] = boardFamilies(sessions, agents, { now: NOW, chip: "prompt" }); // the idle sessions match "waiting for prompt" themselves
  assert.deepEqual(p.families.map((f) => [f.a.id, f.hit, f.kids.length]).sort(), [["s1", true, 0], ["s2", true, 0]]);
});

test("boardFamilies: searching a session's title shows its whole family; searching an agent shows only it", () => {
  const sessions = [S("s1", { name: "checkout work" }), S("s2", { name: "docs" })];
  const agents = [A("a1", "s1", { name: "form" }), A("a2", "s1", { name: "tests" }), A("a3", "s2", { name: "tests" })];
  const words = (w) => (a) => a.name.includes(w);
  const [g] = boardFamilies(sessions, agents, { now: NOW, match: words("checkout") });
  assert.deepEqual(g.families.map((f) => [f.a.id, f.kids.length]), [["s1", 2]]);
  const [h] = boardFamilies(sessions, agents, { now: NOW, match: words("tests") });
  assert.deepEqual(h.families.map((f) => [f.a.id, f.hit, f.kids.map((k) => k.a.id)]).sort(), [["s1", false, ["a2"]], ["s2", false, ["a3"]]]);
});

test("boardFamilies: projects with something that needs you come first", () => {
  const sessions = [S("s1", { lastAt: NOW }), S("s2", { project: "p2", lastAt: NOW - 9e6 })];
  const agents = [A("a1", "s2", { project: "p2", state: "run", asking: true, lastAt: NOW - 9e6 }), A("o1", null, { project: "p3", lastAt: NOW })];
  assert.deepEqual(boardFamilies(sessions, agents, { now: NOW }).map((g) => g.project), ["p2", "p1", "p3"]);
});

// ---- the family's org chart: nesting by parent, rows of columns
test("familyTree: a subagent hangs under its visible parent; a hidden parent or a loop leaves it at the top", () => {
  const r = (id, parent = null) => ({ a: { id, parent }, s: "done" });
  const tops = familyTree([r("a"), r("b", "a"), r("c", "b"), r("d", "gone"), r("x", "y"), r("y", "x")]);
  assert.deepEqual(tops.map((n) => n.a.id), ["a", "d", "x", "y"]); // x <-> y is a loop: both stay at the top
  assert.deepEqual(tops[0].kids.map((n) => n.a.id), ["b"]);
  assert.deepEqual(tops[0].kids[0].kids.map((n) => n.a.id), ["c"]);
  assert.deepEqual(tops[2].kids, []);
  assert.equal(treeSize(tops), 6);
});

test("treeRows: rows of at most cap columns; a subtree takes its own width", () => {
  const leaf = () => ({ kids: [] });
  const wide = { kids: [leaf(), leaf(), leaf()] };
  assert.deepEqual(treeRows(Array.from({ length: 14 }, leaf), 6).map((r) => r.items.length), [6, 6, 2]);
  assert.equal(treeWidth(wide, 6), 3);
  assert.deepEqual(treeRows([leaf(), wide, leaf(), leaf(), leaf()], 6).map((r) => r.width), [6, 1]);
  assert.equal(treeWidth({ kids: Array.from({ length: 9 }, leaf) }, 6), 6); // its children wrap too
});

// ---- a subagent's last activity is its rows' own time, never the file's mtime (issue: weeks-old agents "active 15 s ago")
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;
/** A synthetic subagent transcript (invented rows) whose last row is `lastAt`, with the file's mtime set to `mtime`. */
function writeAgent(dir, id, { firstAt, lastAt, mtime, handback = true }) {
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: "user", isSidechain: true, timestamp: iso(firstAt), message: { role: "user", content: "do the demo task" } },
    { type: "assistant", isSidechain: true, timestamp: iso(lastAt), message: { role: "assistant", stop_reason: "tool_use", content: handback ? [{ type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: "done" } }] : [{ type: "text", text: "working" }] } },
    { type: "api-request-blob" }, // a row with no time of its own
  ];
  const file = path.join(dir, `agent-${id}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: `demo ${id}`, agentType: "general-purpose" }));
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

test("liveAgents: a weeks-old subagent whose file was touched now is not active now, and stays out of the window", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ld-board-"));
  try {
    const sub = path.join(root, "11111111-0000-0000-0000-000000000001", "subagents");
    const now = Date.now();
    writeAgent(sub, "old1", { firstAt: now - 22 * DAY - 3600e3, lastAt: now - 22 * DAY, mtime: now - 15e3 }); // copied / touched
    writeAgent(sub, "new1", { firstAt: now - 2 * 3600e3, lastAt: now - 3600e3, mtime: now - 3600e3 + 50 });
    const list = await liveAgents(root, { windowMs: 48 * 3600e3 });
    assert.deepEqual(list.map((a) => a.id), ["new1"]);
    assert.equal(list[0].lastAt, now - 3600e3); // the last row's own time, not the mtime
    const all = await liveAgents(root, { windowMs: 60 * DAY });
    const old = all.find((a) => a.id === "old1");
    assert.equal(old.lastAt, now - 22 * DAY);
    assert.ok(now - old.lastAt > 21 * DAY, "it shows weeks ago, not 15 s ago");
    assert.ok(old.bornAt <= old.lastAt && old.startedAt <= old.lastAt); // a copy's new birth time never runs past its last row
    assert.deepEqual(all.map((a) => a.id), ["new1", "old1"]); // newest activity first, not newest mtime
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("liveAgents: the cap keeps the newest by activity, even when touched old files have newer mtimes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ld-board-"));
  try {
    const sub = path.join(root, "11111111-0000-0000-0000-000000000002", "subagents");
    const now = Date.now();
    for (let i = 0; i < 4; i++) writeAgent(sub, `old${i}`, { firstAt: now - 20 * 3600e3, lastAt: now - 20 * 3600e3 + i, mtime: now - 1e3 - i });
    writeAgent(sub, "fresh", { firstAt: now - 600e3, lastAt: now - 300e3, mtime: now - 300e3 });
    const list = await liveAgents(root, { windowMs: 48 * 3600e3, cap: 2 });
    assert.deepEqual(list.map((a) => a.id), ["fresh", "old3"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("placeholderSessions: one older session per unlisted session id, from its subagents", () => {
  const agents = [
    { id: "a1", session: "s-listed", lastAt: 50, startedAt: 10 },
    { id: "a2", session: "s-gone", lastAt: 70, startedAt: 30, bornAt: 20 },
    { id: "a3", session: "s-gone", lastAt: 90, startedAt: 40 },
    { id: "a4", session: null, lastAt: 99, startedAt: 1 },
  ];
  const out = placeholderSessions([{ id: "s-listed" }], agents);
  assert.deepEqual(out, [{ id: "s-gone", kind: "session", placeholder: "older", name: "s-gone", model: null, state: "idle", lastAt: 90, startedAt: 20, bornAt: 20, scan: null }]);
});
