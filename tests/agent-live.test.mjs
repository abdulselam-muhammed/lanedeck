// The agent's live view in lanedeck: transcript rows -> steps (server), chunked reads, the step folding / grouping the page does,
// and the terminal-style log lines of the "Open log" modal.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHUNK, agentTranscript, readChunk, rowsToSteps } from "../server/transcript.mjs";
import { foldSteps, groupItems, handbackOf, latestText, lastN, logLines, mergeSteps, openQuestions, promptOf } from "../src/lib/transcriptSteps.mjs";

const T = "2026-11-27T10:00:00.000Z";
const asst = (blocks) => ({ type: "assistant", timestamp: T, message: { content: blocks } });
const usr = (content) => ({ type: "user", timestamp: T, message: { content } });
const withOff = (rows) => rows.map((row, i) => ({ row, off: i * 100 }));

test("rowsToSteps: prompt, text, tool call with a safe line, result", () => {
  const steps = rowsToSteps(withOff([
    usr("Fix the demo bug"),
    asst([{ type: "text", text: "Looking at it." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/w/demo/a.ts" } }]),
    usr([{ type: "tool_result", tool_use_id: "t1", content: "SECRET FILE CONTENT" }]),
    asst([{ type: "tool_use", id: "t2", name: "Bash", input: { command: "rm -rf /tmp/x", description: "Clean up" } }]),
  ]));
  assert.deepEqual(steps.map((s) => s.k), ["user", "text", "tool", "result", "tool"]);
  assert.equal(steps[2].desc, "a.ts"); // the basename, not the path
  assert.equal(steps[4].desc, "Clean up"); // the call's own description, never the command
  assert.ok(!JSON.stringify(steps).includes("SECRET FILE CONTENT") && !JSON.stringify(steps).includes("rm -rf"));
  assert.equal(steps[3].for, "t1");
  assert.equal(new Set(steps.map((s) => s.key)).size, steps.length); // keys are unique
});

test("rowsToSteps: questions, plan approval and the hand-back report", () => {
  const steps = rowsToSteps(withOff([asst([
    { type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Which port?", header: "Port", options: [{ label: "4981" }, { label: "4982" }] }] } },
    { type: "tool_use", id: "p1", name: "ExitPlanMode", input: { plan: "# Plan\n- step" } },
    { type: "tool_use", id: "h1", name: "SubagentHandback", input: { summary: "All **green**" } },
  ])]));
  assert.deepEqual(steps.map((s) => s.k), ["ask", "plan", "handback"]);
  assert.deepEqual(steps[0].questions[0].options, ["4981", "4982"]);
  assert.equal(steps[1].text, "# Plan\n- step");
  assert.equal(steps[2].text, "All **green**");
});

test("rowsToSteps: odd rows are skipped, long text is capped", () => {
  const steps = rowsToSteps(withOff([{ type: "summary" }, { type: "assistant", message: { content: "x" } }, asst([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "a".repeat(20000) }])]));
  assert.equal(steps.length, 1);
  assert.ok(steps[0].text.length <= 12001);
});

function tmpTranscript(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ld-live-"));
  const lines = [];
  for (let i = 0; i < n; i++) lines.push(JSON.stringify(asst([{ type: "text", text: `step ${i} ` + "x".repeat(200) }])));
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return { dir, file };
}

test("readChunk: tail, before (load earlier) and after (live) cover the file without gaps or repeats", () => {
  const { dir, file } = tmpTranscript(6000); // about 1.4 MB: three chunks of 512 KB
  try {
    const tail = readChunk(file);
    assert.ok(tail.from > 0 && tail.to === tail.size);
    assert.match(tail.steps[tail.steps.length - 1].text, /^step 5999 /);
    const earlier = readChunk(file, { before: tail.from });
    assert.equal(earlier.to, tail.from);
    assert.match(earlier.steps[earlier.steps.length - 1].text, new RegExp(`^step ${5999 - tail.steps.length} `));
    const all = mergeSteps(earlier.steps, tail.steps);
    assert.equal(all.length, earlier.steps.length + tail.steps.length); // no overlap
    // the live poll: nothing new, then one more row
    assert.equal(readChunk(file, { after: tail.to }).steps.length, 0);
    fs.appendFileSync(file, JSON.stringify(asst([{ type: "text", text: "newest" }])) + "\n");
    const live = readChunk(file, { after: tail.to });
    assert.equal(live.steps.length, 1);
    assert.equal(live.steps[0].text, "newest");
    assert.ok(CHUNK > 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("readChunk: a half-written last line waits for the next read", () => {
  const { dir, file } = tmpTranscript(2);
  try {
    const before = readChunk(file);
    fs.appendFileSync(file, '{"type":"assistant","message":{"content":[{"type":"te');
    const mid = readChunk(file, { after: before.to });
    assert.equal(mid.steps.length, 0);
    assert.equal(mid.to, before.to); // the offset did not move past the cut line
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("agentTranscript: finds the file by agent id, refuses odd ids, 404 for unknown", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ld-live-root-"));
  try {
    const sub = path.join(root, "proj", "sess1", "subagents");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "agent-a1b2.jsonl"), JSON.stringify(usr("hello")) + "\n");
    const agents = async () => ({ agents: [{ id: "a1b2", session: "sess1", dir: "proj" }, { id: "evil", session: "..", dir: "proj" }] });
    const ok = await agentTranscript("a1b2", new URLSearchParams(), { agents, root });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.steps[0].text, "hello");
    assert.equal((await agentTranscript("../x", new URLSearchParams(), { agents, root })).status, 400);
    assert.equal((await agentTranscript("nope", new URLSearchParams(), { agents, root })).status, 404);
    assert.equal((await agentTranscript("evil", new URLSearchParams(), { agents, root })).status, 404);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("mergeSteps + foldSteps: a result folds into its call, an answered question stops being open", () => {
  const a = [{ key: "0.0", k: "user", text: "go" }, { key: "100.0", k: "tool", id: "t1", tool: "Read", desc: "a.ts" }, { key: "200.0", k: "ask", id: "q1", questions: [] }];
  const b = [{ key: "150.0", k: "result", for: "t1", err: false }, { key: "100.0", k: "tool", id: "t1", tool: "Read", desc: "a.ts" }];
  const merged = mergeSteps(a, b);
  assert.deepEqual(merged.map((s) => s.key), ["0.0", "100.0", "150.0", "200.0"]);
  const items = foldSteps(merged);
  assert.equal(items.find((s) => s.id === "t1").state, "ok");
  assert.equal(openQuestions(items).length, 1);
  assert.equal(openQuestions(foldSteps([...merged, { key: "300.0", k: "result", for: "q1", err: false }])).length, 0);
  assert.equal(foldSteps([{ key: "1.0", k: "tool", id: "x" }])[0].state, "run");
  assert.equal(foldSteps([{ key: "1.0", k: "tool", id: "x" }, { key: "2.0", k: "result", for: "x", err: true }])[0].state, "err");
  // numeric order: offset 1000 comes after 200
  assert.deepEqual(mergeSteps([{ key: "1000.0" }], [{ key: "200.0" }]).map((s) => s.key), ["200.0", "1000.0"]);
});

test("groupItems: a run of tool calls is one block; picks for the page", () => {
  const items = foldSteps([
    { key: "0.0", k: "user", text: "prompt" },
    { key: "1.0", k: "tool", id: "a", tool: "Read" }, { key: "1.1", k: "tool", id: "b", tool: "Grep" },
    { key: "2.0", k: "text", text: "thinking out loud" },
    { key: "3.0", k: "tool", id: "c", tool: "Edit" },
    { key: "4.0", k: "text", text: "latest words" },
    { key: "5.0", k: "handback", id: "h", text: "report" },
  ]);
  assert.deepEqual(groupItems(items).map((b) => (b.type === "tools" ? `tools:${b.items.length}` : b.item.k)), ["user", "tools:2", "text", "tools:1", "text", "handback"]);
  assert.equal(promptOf(items).text, "prompt");
  assert.equal(latestText(items).text, "latest words");
  assert.equal(handbackOf(items).text, "report");
  assert.equal(handbackOf([]), null);
  assert.equal(lastN(items, 3).shown.length, 3);
  assert.equal(lastN(items, 3).hidden, items.length - 3);
  assert.equal(lastN(items, 99).hidden, 0);
});

test("logLines: one line per text line, marks by kind, long steps cut", () => {
  const items = foldSteps([
    { key: "0.0", k: "user", text: "line one\nline two" },
    { key: "1.0", k: "tool", id: "a", tool: "Read", desc: "a.ts" },
    { key: "2.0", k: "result", for: "a", err: false },
    { key: "3.0", k: "tool", id: "b", tool: "Edit", desc: "b.ts" },
    { key: "4.0", k: "ask", id: "q", questions: [{ q: "Which?", header: "Pick", options: ["A", "B"] }] },
    { key: "5.0", k: "text", text: Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n") },
    { key: "6.0", k: "handback", id: "h", text: "done" },
  ]);
  const lines = logLines(items);
  assert.deepEqual(lines.slice(0, 2).map((l) => [l.kind, l.mark, l.text]), [["prompt", ">", "line one"], ["prompt", "", "line two"]]);
  assert.deepEqual(lines[2], { key: lines[2].key, kind: "ok", mark: "✓", text: "Read  a.ts" });
  assert.equal(lines[3].kind, "run");
  assert.equal(lines[4].kind, "ask");
  assert.match(lines[4].text, /^\[Pick\] Which\?/);
  assert.equal(lines.filter((l) => l.kind === "say").length, 41); // 40 lines + the cut mark
  assert.equal(lines[lines.length - 1].kind, "report");
  assert.equal(new Set(lines.map((l) => l.key)).size, lines.length);
});
