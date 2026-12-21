// The setup file finishes by itself (project.md + map.md exist and the AI's step is ticked) and never leaves the inbox while it
// has an unanswered question (same rule as the Questions page).
//   node --test tests/setup-questions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-setupq-"));
const cfg = path.join(tmp, "config.json");
fs.writeFileSync(cfg, "{}");
process.env.LANEDECK_CONFIG = cfg;
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const { archiveSetup } = await import("../server/setup.mjs");

// the current template: nothing for the human to review
const STEPS = "## Steps\n- [ ] Copy the prompt below and send it to your AI.\n- [x] The AI writes project.md, map.md and glossary.md.\n";
// the old template: a third, human step "review the map"
const LEGACY = "## Steps\n- [x] Copy the prompt below and send it to your AI.\n- [x] The AI writes project.md, map.md and glossary.md.\n- [ ] Review the work map it drew and correct it.\n";
const LEGACY_AR = "## الخطوات\n- [x] انسخ الـ prompt أدناه وأرسله إلى الـ AI.\n- [x] الـ AI يكتب project.md و map.md و glossary.md.\n- [ ] راجع خريطة العمل التي رسمها وصحّحها.\n";
const OPEN = "\n## Q1 — Which branch is the release branch?\nSome context.\n";
const ANSWERED = OPEN + "**Answer:** main\n";
let n = 0;
function project(text, files = ["project.md", "map.md"]) {
  const repo = path.join(tmp, `p${++n}`);
  const inbox = path.join(repo, ".lanedeck", "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, "00-setup.md"), text);
  for (const f of files) fs.writeFileSync(path.join(repo, ".lanedeck", f), "x\n");
  return { repo, inbox, file: { name: "00-setup.md", text }, there: () => fs.existsSync(path.join(inbox, "00-setup.md")), archived: () => fs.existsSync(path.join(inbox, "_archive", "00-setup.md")) };
}

test("a legacy 3-step file with the review step unticked finishes by itself", () => {
  for (const text of [LEGACY, LEGACY_AR]) {
    const p = project(text);
    assert.equal(archiveSetup(p.inbox, p.file, p.repo), true);
    assert.ok(!p.there());
    assert.ok(p.archived());
  }
});

test("a legacy file with an unanswered question is kept", () => {
  const p = project(LEGACY + OPEN);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
  assert.ok(p.there());
  assert.ok(!p.archived());
});

test("a legacy file finishes once its question is answered", () => {
  const p = project(LEGACY + ANSWERED);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), true);
  assert.ok(p.archived());
});

test("the 2-step file finishes when the AI's step is ticked, even with the prompt step unticked", () => {
  const p = project(STEPS);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), true);
  assert.ok(p.archived());
  assert.match(fs.readFileSync(path.join(p.inbox, "_archive", "00-setup.md"), "utf8"), /- \[x\] Copy the prompt/);
});

test("the 2-step file with an unanswered question is kept", () => {
  const p = project(STEPS + OPEN);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
  assert.ok(p.there());
});

test("the file is kept while the AI's step is not ticked", () => {
  const p = project(STEPS.replace("[x]", "[ ]"));
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
  assert.ok(p.there());
});

test("the file is kept while map.md or project.md is missing", () => {
  for (const have of [["project.md"], ["map.md"], []]) {
    const p = project(STEPS, have);
    assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
    assert.ok(p.there());
  }
});

const age = (p, ms) => { const d = new Date(Date.now() - ms); for (const f of ["project.md", "map.md"]) { const q = path.join(p.repo, ".lanedeck", f); if (fs.existsSync(q)) fs.utimesSync(q, d, d); } };
const FORGOT = "## Steps\n- [ ] Copy the prompt below and send it to your AI.\n- [ ] The AI writes project.md, map.md and glossary.md.\n";

test("the AI forgot to tick its step: the file finishes once both files are 10+ minutes old", () => {
  const p = project(FORGOT);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false, "fresh files: the AI may still be writing");
  assert.ok(p.there());
  age(p, 11 * 60 * 1000);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), true);
  assert.ok(p.archived());
});

test("the AI forgot to tick its step: one fresh file is enough to wait", () => {
  const p = project(FORGOT);
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(path.join(p.repo, ".lanedeck", "project.md"), old, old);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
  assert.ok(p.there());
});

test("old files with an open question and an unticked step still keep the file", () => {
  const p = project(FORGOT + OPEN);
  age(p, 60 * 60 * 1000);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
  assert.ok(p.there());
});

test("old files but a missing map.md keep the file", () => {
  const p = project(FORGOT, ["project.md"]);
  age(p, 60 * 60 * 1000);
  assert.equal(archiveSetup(p.inbox, p.file, p.repo), false);
});
