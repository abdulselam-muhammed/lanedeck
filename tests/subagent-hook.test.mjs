import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { decide, findMapDir, handbackText, readTranscript, run } from "../plugin/scripts/lib/map-changes.mjs";

const SCRIPT = path.resolve("plugin/scripts/subagent-map-changes.mjs");
const stop = (extra = {}) => ({ hook_event_name: "SubagentStop", stop_hook_active: false, agent_id: "a1", agent_type: "general-purpose", last_assistant_message: "Done. PR #5 opened.", ...extra });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ld-hook-"));

test("hook: blocks a subagent in a lanedeck project that has no Map changes line", () => {
  const d = decide(stop(), { hasMap: true, changed: true });
  assert.equal(d.block, true);
  assert.match(d.reason, /Map changes:/);
});
test("hook: lets it stop when the report has a Map changes section (or none)", () => {
  assert.equal(decide(stop({ last_assistant_message: "Done.\n\nMap changes:\n- Reset mail | wait | PR #5" }), { hasMap: true, changed: true }).block, false);
  assert.equal(decide(stop({ last_assistant_message: "Done.\n**Map changes:** none" }), { hasMap: true }).block, false);
  assert.equal(decide(stop({ last_assistant_message: "Done." }), { hasMap: true, changed: true, reportText: "report\nMap changes: none" }).block, false);
});
test("hook: never blocks when stop_hook_active is true (no loops)", () => {
  assert.equal(decide(stop({ stop_hook_active: true }), { hasMap: true }).block, false);
});
test("hook: never blocks outside a lanedeck project, or on bad input", () => {
  assert.equal(decide(stop(), { hasMap: false }).block, false);
  assert.equal(decide(null, { hasMap: true }).block, false);
});
test("hook: findMapDir finds map.md in a parent folder", () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, ".lanedeck"));
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    assert.equal(findMapDir(path.join(root, "src", "deep")), null);
    fs.writeFileSync(path.join(root, ".lanedeck", "map.md"), "x");
    assert.equal(findMapDir(path.join(root, "src", "deep")), root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("hook: reads the SubagentHandback message from the transcript tail", () => {
  const root = tmp();
  try {
    const f = path.join(root, "t.jsonl");
    fs.writeFileSync(f, "{not json SubagentHandback\n" + JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "ok\nMap changes: none" } }] } }) + "\n");
    assert.match(handbackText(f), /Map changes: none/);
    assert.equal(handbackText(path.join(root, "missing")), "");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("hook: the script exits 2 with a stderr message, 0 when allowed, and prints no file content", () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, ".lanedeck"));
    fs.writeFileSync(path.join(root, ".lanedeck", "map.md"), "SECRET-MAP-CONTENT");
    const run = (input) => spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(input), encoding: "utf8" });
    const tr = path.join(root, "t.jsonl");
    fs.writeFileSync(tr, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: {} }] } }) + "\n");
    const blocked = run(stop({ cwd: root, agent_transcript_path: tr }));
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /Map changes:/);
    assert.ok(!blocked.stdout.includes("SECRET") && !blocked.stderr.includes("SECRET"));
    assert.equal(run(stop({ cwd: root, agent_transcript_path: tr, stop_hook_active: true })).status, 0);
    assert.equal(run(stop({ cwd: root, agent_transcript_path: tr, last_assistant_message: "Map changes: none" })).status, 0);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { input: "garbage", encoding: "utf8" }).status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const line = (...content) => JSON.stringify({ type: "assistant", message: { role: "assistant", content } }) + "\n";
const tool = (name, input = {}) => ({ type: "tool_use", name, input });
test("hook: Map changes label accepts bold and any case", () => {
  for (const t of ["**Map changes**: none", "**Map changes:** none", "map CHANGES: x", "- **Map changes:**\n  - a", "__Map changes__: none"]) {
    assert.equal(decide(stop({ last_assistant_message: "Done.\n" + t }), { hasMap: true, changed: true }).block, false, t);
  }
  assert.equal(decide(stop({ last_assistant_message: "I updated the map changes list" }), { hasMap: true, changed: true }).block, true);
});
test("hook: read-only agent types are never blocked", () => {
  for (const agent_type of ["Explore", "Plan", "claude-code-guide", "web-fetch", "statusline-setup", "fork"]) {
    assert.equal(decide(stop({ agent_type }), { hasMap: true, changed: true }).block, false, agent_type);
  }
});
test("hook: no change in the transcript means no block", () => {
  assert.equal(decide(stop(), { hasMap: true, changed: false }).block, false);
});
test("hook: readTranscript sees edits, commits, pushes and PRs, and the last assistant text", () => {
  const root = tmp();
  try {
    const f = path.join(root, "t.jsonl");
    const w = (...lines) => fs.writeFileSync(f, lines.join(""));
    w(line(tool("Read")), line(tool("Bash", { command: "git status" })), line({ type: "text", text: "all read" }));
    assert.deepEqual(readTranscript(f), { handback: "", lastText: "all read\n", changed: false });
    for (const t of [tool("Edit"), tool("Write"), tool("MultiEdit"), tool("NotebookEdit"), tool("Bash", { command: "git commit -m x" }), tool("PowerShell", { command: "git -C d push" }), tool("Bash", { command: "gh pr create --fill" })]) {
      w(line(t));
      assert.equal(readTranscript(f).changed, true, t.name + JSON.stringify(t.input));
    }
    w(line(tool("Bash", { command: "echo git committed" })));
    assert.equal(readTranscript(f).changed, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("hook: last assistant text from the transcript counts when last_assistant_message is missing", () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, ".lanedeck"));
    fs.writeFileSync(path.join(root, ".lanedeck", "map.md"), "x");
    const tr = path.join(root, "t.jsonl");
    const go = () => run(JSON.stringify({ cwd: root, agent_type: "general-purpose", agent_transcript_path: tr })).code;
    fs.writeFileSync(tr, line(tool("Write")) + line({ type: "text", text: "done" }));
    assert.equal(go(), 2);
    fs.writeFileSync(tr, line(tool("Write")) + line({ type: "text", text: "done\n**Map changes**: none" }));
    assert.equal(go(), 0);
    fs.writeFileSync(tr, line({ type: "text", text: "just reading" }));
    assert.equal(go(), 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("hook: the script runs through a symlink or junction", (t) => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, ".lanedeck"));
    fs.writeFileSync(path.join(root, ".lanedeck", "map.md"), "x");
    const tr = path.join(root, "t.jsonl");
    fs.writeFileSync(tr, line(tool("Edit")));
    const link = path.join(os.tmpdir(), "ld-link-" + process.pid);
    try { fs.symlinkSync(path.resolve("plugin/scripts"), link, "junction"); } catch { return t.skip("cannot create a link here"); }
    try {
      const r = spawnSync(process.execPath, [path.join(link, "subagent-map-changes.mjs")], { input: JSON.stringify(stop({ cwd: root, agent_transcript_path: tr })), encoding: "utf8" });
      assert.equal(r.status, 2);
    } finally { fs.rmSync(link, { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
