// The source control panel against real throw-away repositories (server/git/actions.mjs stage / unstage / commit / commit and push,
// server/git/graph.mjs changes() and the staged / unstaged diffs): a local bare "origin", a clone the actions run in (demo-app) and a
// second clone that moves origin behind its back. No network.
//   node --test tests/git-commit.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createGitActions, messageFileOf } from "../server/git/actions.mjs";
import { createReader } from "../server/git/graph.mjs";
import { display } from "../server/git/actions-logic.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-gitsc-"));
const origin = path.join(tmp, "origin.git");
const repo = path.join(tmp, "demo-app");
const other = path.join(tmp, "other");
const has = spawnSync("git", ["--version"]).status === 0;
const skip = { skip: !has && "git is not installed" };

const ID = ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"];
const gitIn = (cwd, ...a) => {
  const r = spawnSync("git", [...ID, ...a], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.replace(/\n$/, "");
};
const g = (...a) => gitIn(repo, ...a);
const o = (...a) => gitIn(other, ...a);
const write = (dir, f, text) => fs.writeFileSync(path.join(dir, f), text);
const read = (f) => fs.readFileSync(path.join(repo, f), "utf8");
const staged = () => g("diff", "--cached", "--name-only", "--no-renames").split("\n").filter(Boolean).sort();

const actions = createGitActions({ projectOf: (pid) => (pid === "demo" ? { id: "demo", repoPath: repo } : null) });
const reader = createReader(repo);

/** Ask (dry run), then run exactly what was shown, like the page does. Resolves the answer, or the error {code, message, detail}. */
async function act(body) {
  let steps;
  try {
    ({ steps } = await actions.act("demo", { ...body, dryRun: true }));
    return { steps, ...(await actions.act("demo", { ...body, confirm: steps })) };
  } catch (e) {
    return { steps, error: e.code, message: e.msg, detail: e.detail ?? "" };
  }
}
/** Stage / unstage as the panel does: at once, without a confirmation. */
async function quick(body) {
  try {
    return await actions.act("demo", body);
  } catch (e) {
    return { error: e.code };
  }
}

before(() => {
  if (!has) return;
  gitIn(tmp, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(tmp, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "alice"], ["user.email", "alice@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", ".git/hooks"]]) g("config", k, v);
  write(repo, "a.txt", "one\n");
  write(repo, "keep.txt", "keep\n");
  g("add", "a.txt", "keep.txt");
  g("commit", "-q", "-m", "first");
  g("push", "-q", "-u", "origin", "main");
  gitIn(tmp, "clone", "-q", origin, other);
  for (const [k, v] of [["user.name", "bob"], ["user.email", "bob@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) o("config", k, v);
});
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test("changes: staged, changed again, untracked, and the stashes", skip, async () => {
  write(repo, "a.txt", "one\ntwo\n");
  g("add", "a.txt");
  write(repo, "a.txt", "one\ntwo\nthree\n");
  write(repo, "new file.txt", "hello\n");
  const c = await reader.changes();
  const by = (area) => c.files.filter((f) => f.area === area).map((f) => `${f.status} ${f.path} +${f.additions}-${f.deletions}`);
  assert.deepEqual(by("staged"), ["M a.txt +1-0"]); // the index against HEAD
  assert.deepEqual(by("unstaged"), ["M a.txt +1-0"]); // the working tree against the index
  assert.deepEqual(by("untracked"), ["? new file.txt +0-0"]);
  assert.deepEqual(c.stashes, []);
  // the two halves of the same file have their own diffs
  assert.match((await reader.diff("WIP", "a.txt", null, "staged")).diff, /^\+two$/m);
  assert.doesNotMatch((await reader.diff("WIP", "a.txt", null, "staged")).diff, /three/);
  assert.match((await reader.diff("WIP", "a.txt", null, "unstaged")).diff, /^\+three$/m);
  assert.doesNotMatch((await reader.diff("WIP", "a.txt", null, "unstaged")).diff, /^\+two$/m);
  await assert.rejects(reader.diff("WIP", "a.txt", null, "worktree"), /bad-request/);
  // stashes are listed (read only), newest first
  g("stash", "push", "-q", "--include-untracked", "-m", "parked work");
  const s = await reader.changes();
  assert.equal(s.files.length, 0);
  assert.equal(s.stashCount, 1);
  assert.equal(s.stashes[0].ref, "stash@{0}");
  assert.match(s.stashes[0].subject, /parked work/);
  assert.match(s.stashes[0].sha, /^[0-9a-f]{40}$/);
  g("stash", "pop", "-q");
  g("restore", "--staged", "--", "a.txt");
});

test("stage and unstage specific files, without a confirmation, files untouched", skip, async () => {
  write(repo, "b.txt", "bee\n");
  assert.deepEqual(staged(), []);
  const r = await quick({ action: "stage", paths: ["b.txt", "new file.txt"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.message, /2/);
  assert.deepEqual(staged(), ["b.txt", "new file.txt"]);
  // the dry run shows the literal pathspecs
  assert.deepEqual((await actions.act("demo", { action: "stage", paths: ["a.txt"], dryRun: true })).steps, ["git --literal-pathspecs add -- a.txt"]);
  // a file with no change to stage, or not staged, is refused
  assert.equal((await quick({ action: "stage", paths: ["keep.txt"] })).error, "not-changed");
  assert.equal((await quick({ action: "stage", paths: ["../outside.txt"] })).error, "bad-path");
  assert.equal((await quick({ action: "unstage", paths: ["a.txt"] })).error, "not-staged");
  const u = await quick({ action: "unstage", paths: ["b.txt"] });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(staged(), ["new file.txt"]);
  assert.equal(read("b.txt"), "bee\n", "unstage never touches the file");
  assert.equal(read("a.txt"), "one\ntwo\nthree\n");
});

test("stage all, unstage all: the index moves, the working tree does not", skip, async () => {
  const s = await act({ action: "stage", all: true });
  assert.deepEqual(s.steps, ["git add -A"]);
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.deepEqual(staged(), ["a.txt", "b.txt", "new file.txt"]);
  const u = await act({ action: "unstage", all: true });
  assert.deepEqual(u.steps, ["git restore --staged -- ."]);
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(staged(), []);
  assert.equal(read("a.txt"), "one\ntwo\nthree\n");
  assert.equal(read("b.txt"), "bee\n");
  assert.equal(read("new file.txt"), "hello\n");
  assert.equal((await quick({ action: "unstage", all: true })).error, "why.nothing-staged");
});

test("a staged rename is unstaged with its old name", skip, async () => {
  g("mv", "keep.txt", "kept.txt");
  assert.deepEqual(staged(), ["keep.txt", "kept.txt"]);
  const u = await act({ action: "unstage", paths: ["kept.txt"] });
  assert.deepEqual(u.steps, ["git --literal-pathspecs restore --staged -- kept.txt keep.txt"]);
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(staged(), []);
  fs.renameSync(path.join(repo, "kept.txt"), path.join(repo, "keep.txt"));
});

test("commit: nothing staged is refused, the message goes through a file (Arabic, quotes, $, backticks)", skip, async () => {
  const empty = await act({ action: "commit", branch: "main", summary: "nothing here" });
  assert.equal(empty.error, "why.nothing-staged");
  assert.equal((await act({ action: "commit", branch: "main", summary: "" })).error, "no-summary");
  await quick({ action: "stage", paths: ["a.txt", "b.txt"] });
  const summary = `إصلاح "الفرع" it's $HOME \`whoami\``;
  const description = "Line one; rm -rf / stays text\n\nسطر ثاني";
  const before = g("rev-parse", "HEAD");
  const c = await act({ action: "commit", branch: "main", summary, description });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.steps.length, 1);
  const file = messageFileOf(actions.token, `${summary}\n\n${description}\n`);
  assert.equal(c.steps[0], display(["commit", "-F", file]));
  assert.ok(!file.startsWith(repo.replace(/\\/g, "/")), "the message file is outside the repository");
  assert.equal(fs.existsSync(file), false, "the message file is deleted after the commit");
  assert.equal(g("log", "-1", "--format=%B"), `${summary}\n\n${description}\n`);
  assert.equal(g("log", "-1", "--format=%an <%ae>"), "alice <alice@example.com>", "the user's own identity");
  assert.equal(g("rev-parse", "HEAD~1"), before, "a new commit on top: nothing amended");
  assert.match(c.message, /main/);
  assert.deepEqual(staged(), []);
  assert.equal(read("new file.txt"), "hello\n", "what was not staged stays in the working tree");
  assert.equal((await actions.state("demo")).ahead, 1);
});

test("commit: a pre-commit hook's failure is shown with its own output", skip, async () => {
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\necho 'lint: 2 problems found in new file.txt' >&2\nexit 1\n", { mode: 0o755 });
  try {
    await quick({ action: "stage", paths: ["new file.txt"] });
    const head = g("rev-parse", "HEAD");
    const c = await act({ action: "commit", branch: "main", summary: "add a file" });
    assert.equal(c.error, "commit-failed", JSON.stringify(c));
    assert.match(c.detail, /lint: 2 problems found/);
    assert.equal(g("rev-parse", "HEAD"), head, "no commit was made");
    assert.equal(fs.existsSync(messageFileOf(actions.token, "add a file\n")), false, "the message file is deleted after a failure too");
    assert.deepEqual(staged(), ["new file.txt"], "the staged files stay staged");
  } finally {
    fs.rmSync(hook, { force: true });
  }
});

test("commit and push to the bare origin (never forced)", skip, async () => {
  const c = await act({ action: "commitPush", branch: "main", summary: "add a file, then push" });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.steps.length, 2);
  assert.equal(c.steps[1], "git push origin refs/heads/main:refs/heads/main");
  assert.equal(gitIn(origin, "rev-parse", "main"), g("rev-parse", "HEAD"));
  assert.equal(gitIn(origin, "log", "-1", "--format=%s", "main"), "add a file, then push");
  const s = await actions.state("demo");
  assert.equal(s.ahead, 0);
  assert.equal(s.dirty.staged, 0);
});

test("commit and push: the commit is made, a refused push says so", skip, async () => {
  o("pull", "-q");
  write(other, "bob.txt", "bob\n");
  o("add", "bob.txt");
  o("commit", "-q", "-m", "bob first");
  o("push", "-q", "origin", "main");
  write(repo, "c.txt", "see\n");
  await quick({ action: "stage", paths: ["c.txt"] });
  const head = g("rev-parse", "HEAD");
  const c = await act({ action: "commitPush", branch: "main", summary: "mine" });
  assert.equal(c.error, "committed-not-pushed", JSON.stringify(c));
  assert.ok(c.message.length > 20, "both the commit and the push's reason are told");
  assert.match(c.detail, /rejected|fetch first|non-fast-forward/);
  assert.equal(g("rev-parse", "HEAD~1"), head, "the commit itself was made");
  assert.notEqual(gitIn(origin, "rev-parse", "main"), g("rev-parse", "HEAD"), "nothing was forced");
});

test("remote check: moved on the remote, then unreachable", skip, async () => {
  write(other, "bob2.txt", "more\n");
  o("add", "bob2.txt");
  o("commit", "-q", "-m", "bob second");
  o("push", "-q", "origin", "main");
  const m = await actions.remote("demo", true);
  assert.equal(m.checked, true);
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(m.upstream, "origin/main");
  assert.equal(m.moved, true);
  g("fetch", "-q");
  assert.equal((await actions.remote("demo", true)).moved, false);
  const url = g("remote", "get-url", "origin");
  g("remote", "set-url", "origin", path.join(tmp, "missing.git"));
  try {
    const u = await actions.remote("demo", true);
    assert.equal(u.ok, false);
    assert.equal(u.error, "network");
    assert.ok(u.message.length > 0);
  } finally {
    g("remote", "set-url", "origin", url);
  }
});
