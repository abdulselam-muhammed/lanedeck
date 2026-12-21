// The agents board: the five states, the worked time, the toast transitions, and what judgeRows reads of a question / permission wait.
import { test } from "node:test";
import assert from "node:assert/strict";
import { boardState, span, transitions, workedMs } from "../src/lib/board.mjs";
import { judgeRows } from "../server/inbox.mjs";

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
