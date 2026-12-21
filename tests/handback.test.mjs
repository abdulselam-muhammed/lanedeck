// A report handed back is the end of the work: whatever comes after it (a message never taken up, a stop from
// outside) leaves the agent "done", never "idle" / "stopped — halted before finishing" (issues 3 and 5 of 0.2.3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentState, judgeRows } from "../server/inbox.mjs";

const T = "2026-11-27T10:00:00.000Z";
const assistant = (blocks, stop_reason = "tool_use") => ({ type: "assistant", timestamp: T, message: { content: blocks, stop_reason } });
const user = (content) => ({ type: "user", timestamp: T, message: { content } });
const tool = (name, input = {}) => ({ type: "tool_use", name, input });
const handback = () => tool("SubagentHandback", { summary: "all green" });
const result = () => user([{ type: "tool_result", content: "ok" }]);

test("the hand-back as the last word: handedBack, counted once", () => {
  const j = judgeRows([assistant([tool("Bash", { description: "Run the tests" })]), result(), assistant([handback()]), result()]);
  assert.equal(j.handedBack, true);
  assert.equal(j.handbacks, 1);
  assert.equal(j.lastHandbackAt, Date.parse(T));
  assert.equal(j.step, "Run the tests"); // the hand-back's own description is not a step
  assert.equal(agentState({ ...j, stopped: null, running: false }), "done");
});

test("a message after the hand-back that the agent never took up: still done, not idle (issue 3)", () => {
  const j = judgeRows([assistant([handback()]), result(), user("the report was received, you may stop")]);
  assert.equal(j.handedBack, false); // its last word is no longer the hand-back
  assert.equal(j.handbacks, 1);
  assert.equal(agentState({ ...j, stopped: null, running: false }), "done");
  assert.equal(agentState({ ...j, stopped: null, running: true }), "run"); // it took the message up: working again
});

test("stopped from outside after handing back: done with the note, not 'halted before finishing' (issue 5)", () => {
  const rows = [assistant([handback()]), result(), user("again"), assistant([handback()]), result(), user("again"), assistant([handback()]), result(), user("stop")];
  const j = judgeRows(rows);
  assert.equal(j.handbacks, 3);
  assert.equal(agentState({ ...j, stopped: Date.parse(T), running: false }), "done");
  assert.equal(agentState({ ...j, stopped: Date.parse(T), running: true }), "done");
});

test("stopped from outside with no hand-back at all: stopped early", () => {
  const j = judgeRows([assistant([tool("Edit", { file_path: "/w/a.ts" })]), result()]);
  assert.equal(j.handbacks, 0);
  assert.equal(agentState({ ...j, stopped: Date.parse(T), running: false }), "stopped");
  assert.equal(agentState({ ...j, stopped: null, running: false }), "idle");
  assert.equal(agentState({ ...j, stopped: null, running: true }), "run");
});

test("ended its turn without a hand-back is left to the children (null)", () => {
  const j = judgeRows([assistant([{ type: "text", text: "Waiting for the subagent." }], "end_turn")]);
  assert.equal(j.endedTurn, true);
  assert.equal(agentState({ ...j, stopped: null, running: true }), null);
});

test("the same call repeated back to back is one recent entry with its count", () => {
  const rows = [assistant([handback()]), result(), user("again"), assistant([handback()]), result(), user("again"), assistant([handback()]), result()];
  const { recent } = judgeRows(rows);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].tool, "SubagentHandback");
  assert.equal(recent[0].n, 3);
  const mixed = judgeRows([assistant([tool("Read", { file_path: "/w/a.ts" }), tool("Read", { file_path: "/w/a.ts" }), tool("Read", { file_path: "/w/b.ts" })])]).recent;
  assert.deepEqual(mixed.map((r) => [r.desc, r.n]), [["a.ts", 2], ["b.ts", 1]]);
});

test("resumed after a hand-back and working again: judged as usual, not done (review finding)", () => {
  const rows = [assistant([handback()]), result(), user("one more thing"), assistant([tool("Bash", { description: "Long build" })])];
  const j = judgeRows(rows);
  assert.equal(j.handbacks, 1);
  assert.equal(j.workAfterHandback, true);
  assert.equal(agentState({ ...j, stopped: null, running: false }), "idle"); // quiet in a long tool call: not "done"
  assert.equal(agentState({ ...j, stopped: Date.parse(T), running: false }), "stopped"); // stopped mid-task: stopped early
  const again = judgeRows([...rows, result(), assistant([handback()])]);
  assert.equal(again.workAfterHandback, false);
  assert.equal(agentState({ ...again, stopped: Date.parse(T), running: false }), "done"); // handed back again, then stopped
});

test("the whole-file pass counts hand-backs older than the tail (backlog 12)", async () => {
  const { mkdtempSync, writeFileSync, appendFileSync, statSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { scanTranscript } = await import("../server/inbox.mjs");
  const dir = mkdtempSync(join(tmpdir(), "hb-"));
  try {
    const p = join(dir, "agent-a.jsonl");
    const line = (blocks, ts = T) => JSON.stringify({ type: "assistant", timestamp: ts, message: { content: blocks } }) + "\n";
    writeFileSync(p, line([tool("Bash", { command: "ls" })]) + line([handback()], "2026-11-27T11:00:00.000Z"));
    let sc = scanTranscript(p, statSync(p).size);
    assert.equal(sc.handbacks, 1);
    assert.equal(sc.lastHandbackAt, Date.parse("2026-11-27T11:00:00.000Z"));
    assert.equal(sc.workAfterHandback, false);
    appendFileSync(p, line([tool("Edit", { file_path: "/w/a.ts" })]));
    sc = scanTranscript(p, statSync(p).size); // incremental: only the new bytes
    assert.equal(sc.handbacks, 1);
    assert.equal(sc.workAfterHandback, true);
    appendFileSync(p, line([handback()]));
    sc = scanTranscript(p, statSync(p).size);
    assert.equal(sc.handbacks, 2);
    assert.equal(sc.workAfterHandback, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
