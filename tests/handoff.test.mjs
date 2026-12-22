// Session handoff (rules 3/4): the SessionStart hook script against temp git repos, the rules block upgrade, and the
// .gitignore line that setup writes. No servers, timers or child processes are left behind.
//   node --test tests/handoff.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { buildContext, findProject, format, readMap, readTasks, MAX_CHARS } from "../plugin/scripts/lib/session-context.mjs";
import { protocolUpdate, blockRevision } from "../server/protocol-update.mjs";
import { doSetup, instructionBlock, setupStatus } from "../server/setup.mjs";
import { SHIPPED_BLOCK } from "../server/protocol-hashes.mjs";
import { checkSettings } from "../server/config.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "plugin", "scripts", "session-start.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-handoff-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d); return d; };
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** A git repo with `commits` commits on branch demo. */
function repo(commits = 3) {
  const r = dir();
  g(r, "init", "-q", "-b", "demo");
  for (let i = 1; i <= commits; i++) { fs.writeFileSync(path.join(r, `f${i}.txt`), String(i)); g(r, "add", "."); g(r, "commit", "-q", "-m", `commit number ${i}`); }
  return r;
}
const put = (r, rel, text) => { const p = path.join(r, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const MAP = "<!-- lanedeck protocol: 1 -->\n# Work map\n\n```flow\n> now: Password reset (PR #14)\n> you: Approve the Auth PR\n\n== Auth | done | Login\n- Login form | done | PR #8\n- Password reset | now | PR #14 | in review\n- Reset mail | next | | no provider\n- Invoices | later\n```\n";
const run = (cwd, input = { source: "startup" }) => spawnSync(process.execPath, [SCRIPT], { cwd, input: JSON.stringify({ cwd, ...input }), encoding: "utf8", timeout: 15000 });

test("hook: no .lanedeck folder prints nothing and exits 0", () => {
  const r = repo();
  const out = run(r);
  assert.equal(out.status, 0);
  assert.equal(out.stdout, "");
});

test("hook: a non-repo folder, a missing folder and bad stdin exit 0 and print nothing", () => {
  const plain = dir();
  assert.deepEqual([run(plain).status, run(plain).stdout], [0, ""]);
  const bad = spawnSync(process.execPath, [SCRIPT], { cwd: plain, input: "not json {", encoding: "utf8", timeout: 15000 });
  assert.deepEqual([bad.status, bad.stdout], [0, ""]);
  const gone = spawnSync(process.execPath, [SCRIPT], { cwd: plain, input: JSON.stringify({ cwd: path.join(plain, "nope") }), encoding: "utf8", timeout: 15000 });
  assert.deepEqual([gone.status, gone.stdout], [0, ""]);
});

test("hook: prints the derived state and the handoff with its age", () => {
  const r = repo(12);
  put(r, ".lanedeck/map.md", MAP);
  put(r, ".lanedeck/inbox/reset.md", "# Add password reset\n\n## Steps\n- [x] a\n- [ ] b\n");
  put(r, ".lanedeck/inbox/done.md", "# Finished task\n\n## Steps\n- [x] a\n\n## Result\nDone.\n");
  put(r, ".lanedeck/inbox/_archive/old.md", "# Archived\n");
  put(r, ".lanedeck/handoff.md", "# Handoff\nWritten: 2026-12-22 14:05\n\n## Decisions\n- Links live 1 hour. Why: a link is a password.\n");
  for (let i = 0; i < 20; i++) put(r, `new${i}.txt`, "x");
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, ".lanedeck", "handoff.md"), old, old);
  const out = run(r, { source: "resume" });
  assert.equal(out.status, 0);
  const t = out.stdout;
  assert.match(t, /session start: resume/);
  assert.match(t, /Branch: demo/);
  assert.match(t, /Last 10 commits:/);
  assert.equal((t.match(/^- [0-9a-f]{7,} commit number/gm) || []).length, 10);
  assert.match(t, /commit number 12/);
  assert.doesNotMatch(t, /commit number 2$/m);
  assert.match(t, /Uncommitted: 21 files/); // 20 new files and .lanedeck/
  assert.match(t, /and \d+ more/);
  assert.match(t, /Map now: Password reset \(PR #14\)/);
  assert.match(t, /\[now\] Password reset \(PR #14\)/);
  assert.match(t, /\[next\] Reset mail/);
  assert.doesNotMatch(t, /Invoices/);
  assert.match(t, /Open inbox tasks:\n- Add password reset/);
  assert.doesNotMatch(t, /Finished task|Archived/);
  assert.match(t, /## Handoff \(.lanedeck\/handoff.md, file written 3 hours ago\)/);
  assert.match(t, /Links live 1 hour/);
  assert.ok(t.length < MAX_CHARS);
});

test("hook: works from a sub folder, up to the git root, and not from a folder above the repo", () => {
  const r = repo(1);
  put(r, ".lanedeck/map.md", MAP);
  put(r, "src/deep/x.txt", "x");
  assert.equal(findProject(path.join(r, "src", "deep")), r);
  assert.match(run(path.join(r, "src", "deep")).stdout, /Branch: demo/);
  const outer = dir();
  put(outer, ".lanedeck/map.md", MAP);
  const inner = path.join(outer, "inner");
  fs.mkdirSync(inner);
  g(inner, "init", "-q", "-b", "demo"); // a repo inside a folder that has .lanedeck: the git root stops the search
  assert.equal(findProject(inner), null);
  assert.equal(run(inner).stdout, "");
});

test("hook: no handoff yet says so; no git still gives the map and the handoff", () => {
  const r = repo(1);
  put(r, ".lanedeck/map.md", MAP);
  assert.match(run(r).stdout, /No \.lanedeck\/handoff\.md yet\. Before this session gets big, run \/lanedeck:handoff\./);
  const bare = dir();
  put(bare, ".lanedeck/map.md", MAP);
  put(bare, ".lanedeck/handoff.md", "# Handoff\n## Decisions\n- keep it small\n");
  const out = run(bare);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Map now: Password reset/);
  assert.match(out.stdout, /keep it small/);
  assert.doesNotMatch(out.stdout, /Branch:/);
});

test("hook: the whole output stays under 9,000 characters and the handoff is cut last, with a note", () => {
  const r = repo(12);
  put(r, ".lanedeck/map.md", MAP.replace("```\n", Array.from({ length: 40 }, (_, i) => `- Step ${i} with a rather long label to take up room ${"x".repeat(100)} | next | PR #${i}`).join("\n") + "\n```\n"));
  for (let i = 0; i < 40; i++) put(r, `.lanedeck/inbox/t${i}.md`, `# Task ${i} ${"y".repeat(300)}\n`);
  for (let i = 0; i < 40; i++) put(r, `u${i}.txt`, "x");
  put(r, ".lanedeck/handoff.md", "# Handoff\n" + Array.from({ length: 3000 }, (_, i) => `- line ${i} of a very long handoff`).join("\n"));
  const t = run(r).stdout;
  assert.ok(t.length <= MAX_CHARS, `length ${t.length}`);
  assert.ok(t.length > 6000, "the handoff should still fill what is left");
  assert.match(t, /\[handoff\.md cut here: \d+ characters in all; read the file for the rest\]/);
  assert.match(t, /Branch: demo/);
  assert.match(t, /Map now:/);
  assert.match(t, /line 0 of a very long handoff/); // the start of the handoff is kept
});

test("hook: a handoff with no room left is replaced by a note, not dropped silently", () => {
  const parts = { source: "startup", branch: "b", commits: ["a".repeat(3000)], handoff: { text: "z".repeat(5000), age: "just now" } };
  const t = format(parts, 500);
  assert.ok(t.length <= 500);
  const roomy = format({ source: "startup", branch: "b", handoff: { text: "z".repeat(5000), age: "just now" } }, 600);
  assert.ok(roomy.length <= 600);
  assert.match(roomy, /handoff\.md cut here: 5000 characters/);
});

test("hook: a stalled git or a tiny deadline never blocks (returns fast with what it has)", async () => {
  const r = repo(1);
  put(r, ".lanedeck/map.md", MAP);
  put(r, ".lanedeck/handoff.md", "# Handoff\n- kept\n");
  const t0 = Date.now();
  const text = await buildContext(r, { deadline: 1, gitTimeout: 1 });
  assert.ok(Date.now() - t0 < 1500, "returned promptly");
  assert.match(text, /Map now: Password reset/);
  assert.match(text, /kept/);
  assert.equal(await buildContext(dir(), {}), "");
});

test("hook: the map and task readers", () => {
  const m = readMap(MAP + "\n```flow\n> now: second block is ignored\n```\n");
  assert.equal(m.now, "Password reset (PR #14)");
  assert.deepEqual(m.items.map((i) => i.state), ["now", "next"]);
  const r = dir();
  put(r, "inbox/a.md", "# A task\n- [ ] x\n");
  put(r, "inbox/b.md", "no heading\n");
  put(r, "inbox/_x.md", "# hidden\n");
  assert.deepEqual(readTasks(path.join(r, "inbox")), ["A task", "b"]);
});

test("hooks.json: SessionStart with the four matchers, and the SubagentStop hook is kept", () => {
  const h = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin", "hooks", "hooks.json"), "utf8")).hooks;
  assert.equal(h.SessionStart[0].matcher, "startup|resume|clear|compact");
  assert.match(h.SessionStart[0].hooks[0].command, /session-start\.mjs/);
  assert.match(h.SubagentStop[0].hooks[0].command, /subagent-map-changes\.mjs/);
});

// ---- the rules block: a project carrying the previous shipped block ----
const PREVIOUS_BLOCK = [
  "<!-- lanedeck:start -->",
  "<!-- lanedeck rules: 2 -->",
  "This project is tracked with lanedeck. Read `.lanedeck/PROTOCOL.md` before working.",
  "Keep one task file per task in `.lanedeck/inbox/` (`## Steps`, `## Q<n> — ...` questions, `## Result`) and keep `.lanedeck/map.md` current.",
  "Every question you write comes with its options and your recommendation: `**Options:**` (`- A) ...`) and `**Suggested:** A — reason`.",
  "A subagent never edits `map.md`; it ends its final report with `Map changes:` (step, new state, PR; or `none`). The parent applies each subagent's changes to `map.md` as soon as that subagent finishes; an agent with no parent updates it whenever a step changes state.",
  "Never delete a line a human wrote in `map.md` or `glossary.md`; ask instead of guessing.",
  "<!-- lanedeck:end -->",
].join("\n");
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("rules: the previous shipped block is known, and the current one is newer and mentions the handoff", () => {
  assert.ok(SHIPPED_BLOCK.includes(sha(PREVIOUS_BLOCK)), "the previous block must stay in server/protocol-hashes.mjs");
  const cur = instructionBlock();
  assert.ok(blockRevision(cur) > blockRevision(PREVIOUS_BLOCK));
  assert.match(cur, /\.lanedeck\/handoff\.md/);
  assert.match(cur, /\/lanedeck:handoff/);
});

test("rules: a project with the previous block is upgraded by the automatic pass; an edited block is only reported", () => {
  const cur = instructionBlock().replace(/\r\n/g, "\n").trimEnd();
  const a = dir(); doSetup(a, "en");
  put(a, "CLAUDE.md", `# My project\n\nHello.\n\n${PREVIOUS_BLOCK}\n\nAfter the block.\n`);
  assert.deepEqual(protocolUpdate(a), { protocol: false, blocks: [], edited: false, errors: [] });
  assert.equal(fs.readFileSync(path.join(a, "CLAUDE.md"), "utf8"), `# My project\n\nHello.\n\n${cur}\n\nAfter the block.\n`);

  const b = dir(); doSetup(b, "en");
  const edited = PREVIOUS_BLOCK.replace("<!-- lanedeck:end -->", "My own rule.\n<!-- lanedeck:end -->");
  put(b, "CLAUDE.md", `${edited}\n`);
  assert.deepEqual(protocolUpdate(b), { protocol: false, blocks: ["CLAUDE.md"], edited: true, errors: [] });
  assert.equal(fs.readFileSync(path.join(b, "CLAUDE.md"), "utf8"), `${edited}\n`);
});

// ---- setup and the .gitignore line ----
test("setup: handoff.md is ignored next to the inbox line, once", () => {
  const r = dir();
  assert.equal(doSetup(r, "en").gitignore, "added");
  const gi = fs.readFileSync(path.join(r, ".gitignore"), "utf8").split("\n");
  assert.ok(gi.includes(".lanedeck/inbox/") && gi.includes(".lanedeck/handoff.md"));
  assert.equal(doSetup(r, "en").gitignore, "present");
  assert.equal(fs.readFileSync(path.join(r, ".gitignore"), "utf8").split("\n").filter((l) => l === ".lanedeck/handoff.md").length, 1);
  assert.deepEqual(setupStatus(r, "en").gitignore.handoff, { line: ".lanedeck/handoff.md", hasLine: true });
});

test("setup: a .gitignore that has only the inbox line gets the handoff line appended; other lines stay", () => {
  const r = dir();
  put(r, ".gitignore", "node_modules/\n.lanedeck/inbox/");
  assert.equal(doSetup(r, "en").gitignore, "added");
  assert.equal(fs.readFileSync(path.join(r, ".gitignore"), "utf8"), "node_modules/\n.lanedeck/inbox/\n.lanedeck/handoff.md\n");
});

test("setup: with handoffInGit the handoff line is not added", () => {
  const r = dir();
  assert.equal(doSetup(r, "en", { handoffInGit: true }).gitignore, "added");
  assert.equal(fs.readFileSync(path.join(r, ".gitignore"), "utf8"), ".lanedeck/inbox/\n");
  assert.equal(setupStatus(r, "en", null, { handoffInGit: true }).gitignore.handoff, null);
  assert.equal(doSetup(r, "en", { handoffInGit: true }).gitignore, "present");
});

test("config: handoffInGit is validated, default off", () => {
  const ok = checkSettings({ projects: [{ id: "demo", name: "Demo", handoffInGit: true }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.projects[0].handoffInGit, true);
  assert.equal(checkSettings({ projects: [{ id: "demo", name: "Demo" }] }).settings.projects[0].handoffInGit, false);
  const bad = checkSettings({ projects: [{ id: "demo", name: "Demo", handoffInGit: "yes" }] });
  assert.equal(bad.ok, false);
  assert.match(bad.key, /handoffInGit/);
});
