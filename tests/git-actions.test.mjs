// The Git graph's actions (server/git/actions.mjs) against real throw-away repositories: a local bare "origin" and two clones
// (demo-app, the one the actions run in, and a second one that moves origin behind its back). No network.
//   node --test tests/git-actions.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createGitActions } from "../server/git/actions.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-gitact-"));
const origin = path.join(tmp, "origin.git");
const repo = path.join(tmp, "demo-app");
const other = path.join(tmp, "other");
const has = spawnSync("git", ["--version"]).status === 0;
const skip = { skip: !has && "git is not installed" };

const ID = ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"];
const gitIn = (cwd, ...a) => {
  const r = spawnSync("git", [...ID, ...a], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const g = (...a) => gitIn(repo, ...a);
const o = (...a) => gitIn(other, ...a);
const write = (dir, f, text) => fs.writeFileSync(path.join(dir, f), text);
const commit = (dir, f, text, msg) => { write(dir, f, text); gitIn(dir, "add", f); gitIn(dir, "commit", "-q", "-m", msg); return gitIn(dir, "rev-parse", "HEAD"); };

let invalidated = 0;
const actions = createGitActions({ projectOf: (pid) => (pid === "demo" ? { id: "demo", repoPath: repo } : null), invalidate: () => { invalidated++; } });

/** Ask (dry run), then run exactly what was shown, like the page does. Resolves the answer, or the error {code, detail}. */
async function act(body) {
  let steps;
  try {
    ({ steps } = await actions.act("demo", { ...body, dryRun: true }));
    return { steps, ...(await actions.act("demo", { ...body, confirm: steps })) };
  } catch (e) {
    return { steps, error: e.code, detail: e.detail ?? "" };
  }
}
const state = () => actions.state("demo");

before(() => {
  if (!has) return;
  gitIn(tmp, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(tmp, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "alice"], ["user.email", "alice@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) g("config", k, v);
  commit(repo, "a.txt", "one\n", "first");
  g("push", "-q", "-u", "origin", "main");
  gitIn(tmp, "clone", "-q", origin, other);
  for (const [k, v] of [["user.name", "bob"], ["user.email", "bob@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) o("config", k, v);
});
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test("state: branch, upstream, origin, token", skip, async () => {
  const s = await state();
  assert.equal(s.branch, "main");
  assert.equal(s.detached, false);
  assert.deepEqual(s.upstream, { remote: "origin", ref: "refs/heads/main", name: "origin/main" });
  assert.equal(s.hasOrigin, true);
  assert.equal(s.blocked.fetch, null);
  assert.equal(s.blocked.stash, "nothing-to-stash");
  assert.equal(s.blocked.pop, "no-stash");
  assert.match(s.token, /^[0-9a-f]{36}$/);
});

test("fetch, then a fast-forward pull", skip, async () => {
  const tip = commit(other, "b.txt", "from bob\n", "bob work");
  o("push", "-q", "origin", "main");
  const before = invalidated;
  const f = await act({ action: "fetch" });
  assert.deepEqual(f.steps, ["git fetch --all --prune"]);
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.ok(invalidated > before, "the graph caches are dropped after an action");
  assert.equal(g("rev-parse", "origin/main"), tip);
  assert.notEqual(g("rev-parse", "HEAD"), tip);
  const p = await act({ action: "pull", branch: "main" });
  assert.deepEqual(p.steps, ["git pull --ff-only --no-rebase --no-autostash"]);
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(g("rev-parse", "HEAD"), tip);
});

test("pull refuses a non-fast-forward, push refuses to overwrite", skip, async () => {
  const mine = commit(repo, "a.txt", "one\nmine\n", "alice work");
  commit(other, "c.txt", "bob again\n", "bob again");
  o("push", "-q", "origin", "main");
  const p = await act({ action: "pull", branch: "main" });
  assert.equal(p.error, "not-ff", JSON.stringify(p));
  assert.equal(g("rev-parse", "HEAD"), mine, "nothing merged or rebased");
  assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false);
  assert.equal(fs.existsSync(path.join(repo, ".git", "rebase-merge")), false);
  const u = await act({ action: "push", branch: "main" });
  assert.deepEqual(u.steps, ["git push origin refs/heads/main:refs/heads/main"]);
  assert.equal(u.error, "push-rejected", JSON.stringify(u));
  assert.notEqual(gitIn(origin, "rev-parse", "main"), mine, "origin kept its history");
  // the test (not the app) puts things back: drop alice's commit
  g("reset", "-q", "--hard", "origin/main");
});

test("push a new branch with a new upstream, then a plain push", skip, async () => {
  const b = await act({ action: "branch", name: "feat/one", from: "HEAD", checkout: true });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.steps.length, 2);
  let s = await state();
  assert.equal(s.branch, "feat/one");
  assert.equal(s.upstream, null);
  assert.equal(s.needsUpstream, true);
  assert.equal((await act({ action: "push", branch: "feat/one" })).error, "why.no-upstream");
  const p = await act({ action: "push", branch: "feat/one", setUpstream: true });
  assert.deepEqual(p.steps, ["git push --set-upstream origin refs/heads/feat/one:refs/heads/feat/one"]);
  assert.equal(p.ok, true, JSON.stringify(p));
  s = await state();
  assert.equal(s.upstream?.name, "origin/feat/one");
  const tip = commit(repo, "f.txt", "feat\n", "feat work");
  const q = await act({ action: "push", branch: "feat/one" });
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(gitIn(origin, "rev-parse", "feat/one"), tip);
  assert.equal((await act({ action: "push", branch: "feat/one", setUpstream: true })).error, "why.has-upstream");
  g("switch", "-q", "main");
});

test("stash with untracked files, pop; a conflicting pop keeps the stash", skip, async () => {
  write(repo, "a.txt", "one\nchanged\n");
  write(repo, "new.txt", "untracked\n");
  const s1 = await act({ action: "stash", branch: "main", message: "my wip" });
  assert.deepEqual(s1.steps, ['git stash push --include-untracked "--message=my wip"']);
  assert.equal(s1.ok, true, JSON.stringify(s1));
  let s = await state();
  assert.equal(s.stashes, 1);
  assert.match(s.stashTop, /my wip/);
  assert.deepEqual(s.dirty, { staged: 0, unstaged: 0, untracked: 0 });
  const p1 = await act({ action: "pop", branch: "main" });
  assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(fs.readFileSync(path.join(repo, "new.txt"), "utf8"), "untracked\n");
  assert.equal((await state()).stashes, 0);

  // pop onto uncommitted changes is refused before git runs
  assert.equal((await act({ action: "stash", branch: "main" })).ok, true);
  write(repo, "a.txt", "dirty\n");
  assert.equal((await act({ action: "pop", branch: "main" })).error, "why.dirty-pop");
  g("checkout", "-q", "--", "a.txt");

  // HEAD moved on the same lines: the pop conflicts, git stops, the stash stays
  commit(repo, "a.txt", "one\nother change\n", "conflicting change");
  const p2 = await act({ action: "pop", branch: "main" });
  assert.equal(p2.error, "pop-conflict", JSON.stringify(p2));
  assert.match(p2.detail, /CONFLICT|conflict/);
  s = await state();
  assert.equal(s.stashes, 1, "the stash is kept");
  assert.ok(s.conflicted > 0);
  assert.equal(s.blocked.fetch, "conflicts");
  assert.equal((await act({ action: "fetch" })).error, "why.conflicts");
  // clean up by hand
  g("reset", "-q", "--hard", "origin/main");
  g("clean", "-qfd");
  g("stash", "drop", "-q");
});

test("branch create, checkout, delete with -d only", skip, async () => {
  assert.equal((await act({ action: "branch", name: "topic", from: "HEAD", checkout: false })).ok, true);
  assert.equal((await act({ action: "branch", name: "topic", from: "HEAD" })).error, "exists");
  assert.equal((await act({ action: "branch", name: "bad..name", from: "HEAD" })).error, "bad-name");
  assert.equal((await act({ action: "branch", name: "x", from: "deadbeef" })).error, "not-found");
  assert.equal((await state()).branch, "main", "creating does not switch");
  const c = await act({ action: "checkout", kind: "local", name: "topic" });
  assert.deepEqual(c.steps, ["git switch --no-guess topic"]);
  assert.equal(c.ok, true, JSON.stringify(c));
  commit(repo, "a.txt", "topic version\n", "topic work");
  assert.equal((await act({ action: "delete", name: "topic" })).error, "why.is-current");
  assert.equal((await act({ action: "checkout", kind: "local", name: "main" })).ok, true);
  // a local change that the checkout would overwrite: git refuses, nothing is forced
  write(repo, "a.txt", "uncommitted on main\n");
  const w = await act({ action: "checkout", kind: "local", name: "topic" });
  assert.equal(w.error, "would-overwrite", JSON.stringify(w));
  assert.equal((await state()).branch, "main");
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "uncommitted on main\n");
  g("checkout", "-q", "--", "a.txt");
  // -d refuses a branch with unmerged commits
  const d = await act({ action: "delete", name: "topic" });
  assert.deepEqual(d.steps, ["git branch --delete topic"]);
  assert.equal(d.error, "not-merged", JSON.stringify(d));
  assert.ok(g("rev-parse", "--verify", "topic"));
  // a merged one goes
  assert.equal((await act({ action: "branch", name: "merged-one", from: "HEAD" })).ok, true);
  assert.equal((await act({ action: "delete", name: "merged-one" })).ok, true);
  assert.equal(spawnSync("git", ["rev-parse", "--verify", "-q", "merged-one"], { cwd: repo }).status, 1);
  assert.equal((await act({ action: "delete", name: "nope" })).error, "no-branch");
});

test("check out a remote branch as a tracking local branch", skip, async () => {
  o("fetch", "-q");
  o("switch", "-q", "-c", "from-bob", "origin/main");
  commit(other, "bob.txt", "bob\n", "bob branch");
  o("push", "-q", "origin", "from-bob");
  assert.equal((await act({ action: "fetch" })).ok, true);
  const r = await act({ action: "checkout", kind: "remote", name: "origin/from-bob" });
  assert.deepEqual(r.steps, ["git switch --no-guess --track --create from-bob refs/remotes/origin/from-bob"]);
  assert.equal(r.ok, true, JSON.stringify(r));
  const s = await state();
  assert.equal(s.branch, "from-bob");
  assert.equal(s.upstream?.name, "origin/from-bob");
  assert.equal((await act({ action: "checkout", kind: "remote", name: "origin/from-bob" })).error, "local-exists");
  assert.equal((await act({ action: "checkout", kind: "local", name: "main" })).ok, true);
});

test("tags: light and annotated", skip, async () => {
  const head = g("rev-parse", "HEAD");
  const l = await act({ action: "tag", name: "v1", sha: head.slice(0, 8) });
  assert.deepEqual(l.steps, [`git -c tag.gpgSign=false tag v1 ${head}`]);
  assert.equal(l.ok, true, JSON.stringify(l));
  assert.equal(g("cat-file", "-t", "v1"), "commit");
  const a = await act({ action: "tag", name: "v2", sha: head, annotated: true, message: "release two" });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(g("cat-file", "-t", "v2"), "tag");
  assert.equal(g("tag", "-l", "--format=%(contents:subject)", "v2"), "release two");
  assert.equal((await act({ action: "tag", name: "v1", sha: head })).error, "exists");
  assert.equal(gitIn(origin, "tag", "-l"), "", "a tag stays local");
});

test("actions are off mid-merge, with a locked index, on a detached HEAD", skip, async () => {
  g("switch", "-q", "-c", "clash");
  commit(repo, "a.txt", "clash side\n", "clash");
  g("switch", "-q", "main");
  commit(repo, "a.txt", "main side\n", "main side");
  spawnSync("git", [...ID, "merge", "clash"], { cwd: repo });
  assert.ok(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")));
  let s = await state();
  assert.equal(s.op, "merge");
  for (const a of ["fetch", "pull", "push", "stash", "pop", "branch"]) assert.equal(s.blocked[a], "op-merge", a);
  assert.equal((await act({ action: "fetch" })).error, "why.op-merge");
  assert.equal((await act({ action: "tag", name: "x", sha: g("rev-parse", "HEAD") })).error, "why.op-merge");
  g("merge", "--abort");
  g("reset", "-q", "--hard", "origin/main");

  fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
  s = await state();
  assert.equal(s.blocked.fetch, "locked");
  assert.equal((await act({ action: "branch", name: "y", from: "HEAD" })).error, "why.locked");
  fs.rmSync(path.join(repo, ".git", "index.lock"));

  g("checkout", "-q", "--detach");
  s = await state();
  assert.equal(s.detached, true);
  assert.equal(s.blocked.push, "detached");
  assert.equal((await act({ action: "checkout", kind: "local", name: "main" })).error, "why.detached");
  g("switch", "-q", "main");
  assert.equal((await state()).blocked.fetch, null);
});

test("what runs is what was confirmed; one action at a time", skip, async () => {
  write(repo, "w.txt", "wip\n");
  const { steps } = await actions.act("demo", { action: "stash", branch: "main", dryRun: true });
  await assert.rejects(actions.act("demo", { action: "stash", branch: "main", confirm: ["git stash push"] }), (e) => e.code === "state-changed");
  g("switch", "-q", "-c", "moved");
  await assert.rejects(actions.act("demo", { action: "stash", branch: "main", confirm: steps }), (e) => e.code === "state-changed");
  g("switch", "-q", "main");
  fs.rmSync(path.join(repo, "w.txt"));
  const both = await Promise.allSettled([actions.act("demo", { action: "fetch", confirm: ["git fetch --all --prune"] }), actions.act("demo", { action: "fetch", confirm: ["git fetch --all --prune"] })]);
  assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(both.find((x) => x.status === "rejected").reason.code, "busy");
});

test("a remote that cannot be reached fails fast with a clear code", skip, async () => {
  g("remote", "add", "broken", "http://127.0.0.1:9/none.git");
  const t0 = Date.now();
  const r = await act({ action: "fetch" });
  assert.equal(r.error, "network", JSON.stringify(r));
  assert.ok(Date.now() - t0 < 60e3);
  g("remote", "remove", "broken");
});

test("HTTP: GET state, POST needs JSON and the token", skip, async () => {
  const srv = http.createServer(async (req, res) => { if (!(await actions.handle(req, res, new URL(req.url, "http://x"), "demo"))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}/api/git/actions`;
  try {
    const s = await (await fetch(base)).json();
    assert.equal(s.branch, "main");
    const post = (headers, body) => fetch(base, { method: "POST", headers, body });
    assert.equal((await post({ "content-type": "text/plain", "x-lanedeck-git": s.token }, "{}")).status, 415);
    const noTok = await post({ "content-type": "application/json" }, JSON.stringify({ action: "fetch", dryRun: true }));
    assert.equal(noTok.status, 403);
    assert.equal((await noTok.json()).error, "bad-token");
    const dry = await post({ "content-type": "application/json", "x-lanedeck-git": s.token }, JSON.stringify({ action: "fetch", dryRun: true }));
    assert.deepEqual((await dry.json()).steps, ["git fetch --all --prune"]);
    const badA = await post({ "content-type": "application/json", "x-lanedeck-git": s.token }, JSON.stringify({ action: "reset", dryRun: true }));
    assert.equal(badA.status, 400);
    const j = await badA.json();
    assert.equal(j.error, "bad-request");
    assert.equal(typeof j.message, "string");
    assert.equal((await fetch(base, { method: "DELETE" })).status, 405);
  } finally {
    srv.close();
  }
});
