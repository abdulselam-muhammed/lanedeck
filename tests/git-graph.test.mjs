// The Git graph readers (server/git/graph.mjs) against a real throw-away repo, plus the pure parsers and the input checks.
//   node --test tests/git-graph.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { changeLists, createGitApi, createReader, parseLog, parseNameStatus, parseNumstat, parseRefs, parseStashes, parseStatus, parseStatusEntries, parseStatusFiles, parseTrack, validRepoPath, DIFF_CAP } from "../server/git/graph.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-git-"));
const repo = path.join(tmp, "demo-app");
const has = spawnSync("git", ["--version"]).status === 0;
const g = (...a) => {
  const r = spawnSync("git", ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(a.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
};
const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
const shas = {};

before(() => {
  if (!has) return;
  fs.mkdirSync(repo, { recursive: true });
  g("init", "-q", "-b", "main");
  write("a.txt", "one\n"); g("add", "."); g("commit", "-q", "-m", "first: with | pipes and \"quotes\" and ünïcode");
  shas.first = g("rev-parse", "HEAD");
  g("checkout", "-q", "-b", "feature");
  write("b.txt", "feature\n"); g("add", "."); g("commit", "-q", "-m", "feature work");
  g("checkout", "-q", "main");
  write("a.txt", "one\ntwo\n"); g("add", "."); g("commit", "-q", "-m", "main work", "-m", "A body\nwith lines");
  g("merge", "-q", "--no-ff", "feature", "-m", "merge feature");
  shas.merge = g("rev-parse", "HEAD");
  g("mv", "a.txt", "renamed.txt"); g("commit", "-q", "-m", "rename a");
  shas.rename = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0, 1, 2, 0, 255])); g("add", "."); g("commit", "-q", "-m", "binary");
  shas.bin = g("rev-parse", "HEAD");
  g("tag", "-a", "v1", "-m", "release one", shas.first);
  write("big.txt", "x".repeat(DIFF_CAP * 2) + "\n"); g("add", "big.txt"); g("commit", "-q", "-m", "big file");
  shas.big = g("rev-parse", "HEAD");
  // working tree: staged, unstaged, untracked
  write("renamed.txt", "one\ntwo\nthree\n");
  write("staged.txt", "s\n"); g("add", "staged.txt");
  write("new.txt", "brand new\n");
});
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const skip = { skip: !has && "git is not installed" };

test("parsers", () => {
  assert.deepEqual(parseLog("a1b2c3d\x1fp1 p2\x1f2024-01-02T03:04:05+00:00\x1fa@b.c\x1fAl\x1fsub | x\x1fy\0").map((c) => [c.sha, c.parents, c.subject]), [["a1b2c3d", ["p1", "p2"], "sub | x\x1fy"]]);
  assert.deepEqual(parseTrack("[ahead 2, behind 1]"), { ahead: 2, behind: 1, gone: false });
  assert.equal(parseTrack("[gone]").gone, true);
  assert.deepEqual(parseStatus("M  a\0 M b\0MM c\0?? d\0R  new\0old\0UU e\0"), { staged: 3, unstaged: 2, untracked: 1, conflicted: 1 });
  assert.deepEqual(parseStatusFiles("M  a\x00 M b\x00MM c\x00?? d\x00R  new\x00old\x00UU e\x00"), [
    { path: "a", status: "M", area: "staged" }, { path: "b", status: "M", area: "unstaged" }, { path: "c", status: "M", area: "unstaged" },
    { path: "d", status: "?", area: "untracked" }, { path: "new", oldPath: "old", status: "R", area: "staged" }, { path: "e", status: "U", area: "conflicted" },
  ]);
  assert.deepEqual(parseNameStatus("M\0a.txt\0R100\0old.txt\0new.txt\0A\0b\0"), [{ status: "M", path: "a.txt" }, { status: "R", oldPath: "old.txt", path: "new.txt" }, { status: "A", path: "b" }]);
  const ns = parseNumstat("1\t2\ta.txt\0-\t-\tbin\0" + "0\t0\t\0old\0new\0");
  assert.deepEqual(ns.get("a.txt"), { additions: 1, deletions: 2, binary: false });
  assert.equal(ns.get("bin").binary, true);
  assert.ok(ns.has("new"));
  const refs = parseRefs("refs/heads/main\x1fAAA\x1f\nrefs/remotes/origin/main\x1fAAA\x1f\nrefs/remotes/origin/HEAD\x1fAAA\x1f\nrefs/tags/v1\x1fTAG\x1fAAA\nrefs/stash\x1fS\x1f", "main");
  assert.deepEqual(refs.get("AAA"), [{ name: "main", kind: "local", current: true }, { name: "origin/main", kind: "remote", current: false }, { name: "v1", kind: "tag", current: false }]);
  assert.equal(refs.has("S"), false);
});

test("repo path check", () => {
  for (const ok of ["a.txt", "src/a b/c.ts", "ünï.txt"]) assert.equal(validRepoPath(ok), true, ok);
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "C:/x", "a\\b", "a\0b", "./a", "x".repeat(1001)]) assert.equal(validRepoPath(bad), false, JSON.stringify(bad));
});

test("graph: commits, refs, head, WIP, paging", skip, async () => {
  const r = createReader(repo);
  const out = await r.graph({ limit: 500 });
  assert.equal(out.head.branch, "main");
  assert.equal(out.head.sha, shas.big);
  assert.equal(out.commits.length, 7);
  assert.equal(out.hasMore, false);
  assert.deepEqual(out.wip, { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 });
  const top = out.commits[0];
  assert.equal(top.sha, shas.big);
  assert.deepEqual(top.refs, [{ name: "main", kind: "local", current: true }]);
  const merge = out.commits.find((c) => c.sha === shas.merge);
  assert.equal(merge.parents.length, 2);
  assert.equal(merge.author, "alice");
  assert.equal(merge.email, "alice@example.com");
  assert.match(merge.date, /^\d{4}-\d\d-\d\dT/);
  const first = out.commits.find((c) => c.sha === shas.first);
  assert.equal(first.subject, "first: with | pipes and \"quotes\" and ünïcode");
  assert.ok(first.refs.some((x) => x.kind === "tag" && x.name === "v1"));
  assert.ok(out.commits.some((c) => c.refs.some((x) => x.name === "feature" && x.kind === "local" && !x.current)));
  // topo order: every parent comes after all its children
  const pos = new Map(out.commits.map((c, i) => [c.sha, i]));
  for (const c of out.commits) for (const p of c.parents) assert.ok(pos.get(p) > pos.get(c.sha));
  // paging
  const p1 = await r.graph({ limit: 3 });
  assert.equal(p1.commits.length, 3);
  assert.equal(p1.hasMore, true);
  const p2 = await r.graph({ skip: 3, limit: 500 });
  assert.deepEqual([...p1.commits, ...p2.commits].map((c) => c.sha), out.commits.map((c) => c.sha));
  // a single ref
  const f = await r.graph({ ref: "feature" });
  assert.equal(f.commits.length, 2);
  await assert.rejects(r.graph({ ref: "--all" }), { code: "bad-ref" });
  await assert.rejects(r.graph({ ref: "nope" }), { code: "bad-ref" });
  await assert.rejects(r.graph({ ref: "a b" }), { code: "bad-ref" });
});

test("graph: layout=1 pages are the same as laying out the whole list", skip, async () => {
  const r = createReader(repo);
  const whole = await r.graph({ limit: 500, layout: true });
  assert.equal(whole.rows.length, whole.commits.length);
  assert.ok(whole.maxLanes >= 2);
  const a = await r.graph({ limit: 3, layout: true });
  const b = await r.graph({ skip: 3, limit: 3, layout: true });
  const fresh = createReader(repo); // no cached state: it lays out what comes before itself
  const c = await fresh.graph({ skip: 3, limit: 3, layout: true });
  assert.deepEqual([...a.rows, ...b.rows], whole.rows.slice(0, 6));
  assert.deepEqual(c.rows, b.rows);
});

test("commit detail: merge, rename, binary, body, errors", skip, async () => {
  const r = createReader(repo);
  const m = await r.commit(shas.merge.slice(0, 10));
  assert.equal(m.sha, shas.merge);
  assert.equal(m.parents.length, 2);
  assert.deepEqual(m.files.map((f) => [f.path, f.status]), [["b.txt", "A"]]); // against the first parent
  const rn = await r.commit(shas.rename);
  assert.deepEqual(rn.files.map((f) => [f.status, f.oldPath, f.path]), [["R", "a.txt", "renamed.txt"]]);
  assert.equal(rn.files[0].binary, false);
  const bin = await r.commit(shas.bin);
  assert.deepEqual(bin.files.map((f) => [f.path, f.binary, f.additions]), [["bin.dat", true, 0]]);
  const root = await r.commit(shas.first);
  assert.deepEqual(root.files.map((f) => [f.path, f.status, f.additions]), [["a.txt", "A", 1]]);
  const all = await r.graph({ limit: 500 });
  const work = all.commits.find((c) => c.subject === "main work");
  const d = await r.commit(work.sha);
  assert.equal(d.body, "A body\nwith lines");
  assert.equal(d.subject, "main work");
  await assert.rejects(r.commit("zzzz"), { code: "bad-sha" });
  await assert.rejects(r.commit("--help"), { code: "bad-sha" });
  await assert.rejects(r.commit("deadbeef"), { code: "not-found" });
});

test("diff: commit file, rename, binary, cap, WIP (tracked, staged, untracked)", skip, async () => {
  const r = createReader(repo);
  const d = await r.diff(shas.first, "a.txt");
  assert.match(d.diff, /^diff --git a\/a.txt b\/a.txt/m);
  assert.match(d.diff, /^\+one$/m);
  assert.equal(d.truncated, false);
  const rn = await r.diff(shas.rename, "renamed.txt", "a.txt");
  assert.match(rn.diff, /rename from a.txt/);
  const bin = await r.diff(shas.bin, "bin.dat");
  assert.equal(bin.binary, true);
  const big = await r.diff(shas.big, "big.txt");
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.diff) <= DIFF_CAP);
  assert.match((await r.diff("WIP", "renamed.txt")).diff, /^\+three$/m);
  assert.match((await r.diff("WIP", "staged.txt")).diff, /^\+s$/m);
  assert.match((await r.diff("WIP", "new.txt")).diff, /^\+brand new$/m);
  await assert.rejects(r.diff(shas.first, "../x"), { code: "bad-path" });
  await assert.rejects(r.diff(shas.first, ""), { code: "bad-path" });
  await assert.rejects(r.diff("nothex", "a.txt"), { code: "bad-sha" });
  // a pathspec pattern is a literal name, not a glob
  assert.equal((await r.diff(shas.first, "*.txt")).diff, "");
});

test("commit/WIP: the working tree as a file list", skip, async () => {
  const r = createReader(repo);
  const w = await r.commit("WIP");
  assert.equal(w.sha, "WIP");
  const by = Object.fromEntries(w.files.map((f) => [f.path, f]));
  assert.equal(by["new.txt"].area, "untracked");
  assert.equal(by["staged.txt"].area, "staged");
  assert.ok(w.files.every((f) => ["staged", "unstaged", "untracked", "conflicted"].includes(f.area)));
});

test("branches: local, remote, tags, current, agents", skip, async () => {
  const r = createReader(repo, { agentsOf: async () => [{ id: "a1", title: "Demo agent", branch: "feature" }, { id: "a2", title: "x", branch: "other" }] });
  const b = await r.branches();
  assert.equal(b.head.branch, "main");
  assert.deepEqual(b.local.map((x) => x.name).sort(), ["feature", "main"]);
  assert.equal(b.local.find((x) => x.name === "main").current, true);
  assert.equal(b.local.find((x) => x.name === "main").upstream, null);
  assert.equal(b.local.find((x) => x.name === "main").subject, "big file");
  assert.deepEqual(b.local.find((x) => x.name === "feature").agents, [{ id: "a1", title: "Demo agent" }]);
  assert.equal(b.local.find((x) => x.name === "main").author, "alice"); // who made the tip (for the avatar)
  assert.equal(b.local.find((x) => x.name === "main").email, "alice@example.com");
  assert.deepEqual(b.remote, []);
  assert.deepEqual(b.tags.map((t) => [t.name, t.sha]), [["v1", shas.first]]); // the annotated tag points at its commit
});

test("HTTP: routing, errors in the interface language, no write verbs", skip, async () => {
  const api = createGitApi({ projectOf: (id) => (id === "p" ? { repoPath: repo } : id === "norepo" ? { repoPath: null } : null) });
  const call = async (method, p, pid = "p") => {
    const u = new URL("http://x" + p);
    let status = 0, body = "";
    const res = { writeHead: (s) => { status = s; }, end: (t) => { body = t; } };
    const handled = await api.handle({ method }, res, u, pid);
    return { handled, status, body: body ? JSON.parse(body) : null };
  };
  assert.equal((await call("GET", "/api/other")).handled, false);
  const g1 = await call("GET", "/api/git/graph?limit=2");
  assert.equal(g1.status, 200);
  assert.equal(g1.body.commits.length, 2);
  assert.equal((await call("GET", "/api/git/graph?limit=99999")).body.commits.length, 7); // capped at 500
  assert.equal((await call("GET", "/api/git/commit/" + shas.first)).body.sha, shas.first);
  assert.equal((await call("GET", `/api/git/diff?sha=${shas.first}&path=a.txt`)).status, 200);
  assert.equal((await call("GET", "/api/git/branches")).status, 200);
  const av = await call("GET", `/api/git/avatars?shas=${shas.first},nothex,${"0".repeat(40)}`);
  assert.equal(av.status, 200);
  assert.deepEqual(av.body.avatars["alice@example.com"], { url: null, login: null, name: "alice", bot: false }); // no repo/gh: initials
  assert.deepEqual((await call("GET", "/api/git/avatars?shas=")).body.avatars, {});
  const bad = await call("GET", "/api/git/commit/xyz");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "bad-sha");
  assert.ok(bad.body.message && bad.body.message !== "git.err.bad-sha");
  assert.equal((await call("GET", "/api/git/graph", "norepo")).body.error, "no-repo");
  assert.equal((await call("POST", "/api/git/graph")).status, 405);
  assert.equal((await call("GET", "/api/git/commit/%E0%A4%A")).body.error, "bad-sha");
});

test("not a repository: no-repo", skip, async () => {
  const empty = path.join(tmp, "plain");
  fs.mkdirSync(empty);
  await assert.rejects(createReader(empty).graph(), { code: "no-repo" });
  await assert.rejects(createReader(path.join(tmp, "missing")).graph(), { code: "no-repo" });
});

test("a repository without commits answers an empty graph", skip, async () => {
  const fresh = path.join(tmp, "fresh");
  fs.mkdirSync(fresh);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: fresh });
  const out = await createReader(fresh).graph();
  assert.deepEqual(out.commits, []);
  assert.equal(out.head.sha, null);
  assert.equal(out.head.branch, "main");
  assert.equal(out.hasMore, false);
});

test("the source control lists: a file staged and changed again is in both, a rename keeps its old name, stashes", () => {
  const z = (...parts) => parts.join("\0") + "\0";
  const entries = parseStatusEntries(z("MM a.txt", "R  new.txt", "old.txt", "?? n.txt", "UU c.txt", "!! ignored", " D gone.txt", "A  added.txt"));
  assert.deepEqual(entries[1], { path: "new.txt", oldPath: "old.txt", x: "R", y: " " });
  assert.equal(entries.length, 6);
  assert.deepEqual(changeLists(entries).map((f) => `${f.area}:${f.status}:${f.path}${f.oldPath ? "<" + f.oldPath : ""}`), [
    "staged:M:a.txt", "unstaged:M:a.txt", "staged:R:new.txt<old.txt", "untracked:?:n.txt", "conflicted:U:c.txt", "unstaged:D:gone.txt", "staged:A:added.txt",
  ]);
  const US = "\x1f";
  const st = parseStashes(["a".repeat(40), "stash@{0}", "2026-01-02T03:04:05+00:00", "On main: wip" + US + "x"].join(US) + "\0" + "not a stash\0");
  assert.deepEqual(st, [{ sha: "a".repeat(40), ref: "stash@{0}", date: "2026-01-02T03:04:05+00:00", subject: "On main: wip" + US + "x" }]);
});
