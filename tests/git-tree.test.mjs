// The files map tree (server/git/tree.mjs): the pure parts (ls-files, the activity log, hot score, README blurb, folding) and a real throw-away repo.
//   node --test tests/git-tree.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildTree, collapseDepth, hotScore, parseActivity, parseLsFiles, readmeBlurb, ROOT } from "../server/git/tree.mjs";
import { createReader } from "../server/git/graph.mjs";

const NOW = Date.UTC(2026, 5, 10, 12, 0, 0);

test("parseLsFiles: NUL separated, unique, sorted", () => {
  assert.deepEqual(parseLsFiles("b/x.txt\0a.txt\0b/x.txt\0\0"), ["a.txt", "b/x.txt"]);
});

test("parseActivity: header then NUL separated names, subjects may hold the separator", () => {
  const text = "\x011000\x1falice\x1ffix: a\x1fb\0\nsrc/a.ts\0src/b.ts\0\x012000\x1fbob\x1fdocs\0\nREADME.md\0";
  const a = parseActivity(text);
  assert.equal(a.length, 2);
  assert.deepEqual(a[0], { at: 1000000, author: "alice", subject: "fix: a\x1fb", files: ["src/a.ts", "src/b.ts"] });
  assert.deepEqual(a[1].files, ["README.md"]);
  assert.deepEqual(parseActivity("garbage"), []);
});

test("hotScore: fresh is hot, decays, zero after the window", () => {
  const h = (n) => NOW - n * 3.6e6;
  assert.equal(hotScore(h(0), NOW), 1);
  assert.ok(hotScore(h(24), NOW) > 0.45 && hotScore(h(24), NOW) < 0.55);
  assert.ok(hotScore(h(24), NOW) > hotScore(h(72), NOW));
  assert.equal(hotScore(h(15 * 24), NOW), 0);
  assert.equal(hotScore(null, NOW), 0);
});

test("readmeBlurb: skips headings, badges, html and rules", () => {
  const md = "# Title\n\n[![ci](a.svg)](x)\n<p align=center>\n---\n\nThe **billing** engine, see [docs](http://x) for more.\n\nSecond.";
  assert.equal(readmeBlurb(md), "The billing engine, see docs for more.");
  assert.equal(readmeBlurb("# only a heading"), "");
  assert.ok(readmeBlurb("x".repeat(400)).length <= 140);
});

const fileList = () => ["package.json", "README.md", "src/a.ts", "src/b.ts", "src/ui/c.ts", "docs/x.md"];
const find = (t, id) => t.nodes.find((n) => n.id === id);

test("buildTree: folders, parents, recursive file counts, aggregated activity", () => {
  const act = [
    { at: NOW - 3.6e6, author: "alice", subject: "newest", files: ["src/ui/c.ts"] },
    { at: NOW - 40 * 864e5, author: "bob", subject: "old", files: ["docs/x.md", "gone.ts"] },
  ];
  const t = buildTree(fileList(), act, { now: NOW, readme: (d) => (d === "docs" ? "Guides" : "") });
  assert.equal(t.root, ROOT);
  assert.equal(t.truncated, false);
  assert.equal(find(t, ROOT).files, 6);
  assert.equal(find(t, "src").files, 3);
  assert.equal(find(t, "src/ui").parent, "src");
  assert.equal(find(t, "src/a.ts").parent, "src");
  assert.equal(find(t, "package.json").parent, ROOT);
  assert.equal(find(t, "src/ui/c.ts").lastAuthor, "alice");
  assert.equal(find(t, "src").lastSubject, "newest");
  assert.ok(find(t, "src").hot > 0.9);
  assert.equal(find(t, ROOT).lastAt, NOW - 3.6e6);
  assert.equal(find(t, "docs/x.md").hot, 0);
  assert.equal(find(t, "docs").desc, "Guides", "README wins over the commit subject");
  assert.equal(find(t, "src").desc, "newest", "no README: the last commit subject");
  assert.equal(find(t, "src/a.ts").lastAt, null);
  assert.equal(t.nodes.some((n) => n.id === "gone.ts"), false, "untracked paths are ignored");
});

test("collapseDepth / buildTree: beyond the cap deep folders fold into one node with a count", () => {
  const files = [];
  for (let i = 0; i < 30; i++) files.push(`top.${i}.txt`);
  for (let i = 0; i < 40; i++) files.push(`a/b/c/f${i}.txt`);
  assert.equal(collapseDepth(files, 1000), Infinity);
  const d = collapseDepth(files, 50);
  assert.ok(d < 3);
  const t = buildTree(files, [], { now: NOW, cap: 50 });
  assert.equal(t.truncated, true);
  assert.ok(t.nodes.length <= 50 + 4);
  assert.equal(find(t, "a").files, 40);
  assert.ok(t.nodes.some((n) => n.kind === "dir" && n.collapsed));
  assert.equal(find(t, "a/b/c/f1.txt"), undefined);
});

const has = spawnSync("git", ["--version"]).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-tree-"));
const repo = path.join(tmp, "demo-app");
const g = (...a) => {
  const r = spawnSync("git", ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(a.join(" ") + ": " + r.stderr);
};
const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };

before(() => {
  if (!has) return;
  fs.mkdirSync(repo, { recursive: true });
  g("init", "-q", "-b", "main");
  write("README.md", "# demo\n\nA tiny demo app.\n");
  write("lib/README.md", "# lib\n\nShared helpers.\n");
  write("lib/a.js", "1\n");
  write("lib/b.js", "1\n");
  write("app/main.js", "1\n");
  g("add", "."); g("commit", "-q", "-m", "initial import");
  write("app/main.js", "2\n");
  write("app/new.js", "2\n");
  g("add", "."); g("commit", "-q", "-m", "app: more");
  write("untracked.txt", "x\n");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("reader.tree: a real repo (tracked files only, fresh commits are hot, README descriptions)", { skip: !has }, async () => {
  const r = createReader(repo);
  const t = await r.tree();
  assert.equal(t.truncated, false);
  assert.equal(find(t, "untracked.txt"), undefined);
  assert.equal(find(t, ROOT).files, 6);
  assert.equal(find(t, "lib").files, 3);
  assert.equal(find(t, "lib").desc, "Shared helpers.");
  assert.equal(find(t, ROOT).desc, "A tiny demo app.");
  const app = find(t, "app");
  assert.equal(app.lastSubject, "app: more");
  assert.equal(app.lastAuthor, "alice");
  assert.ok(app.hot > 0.9);
  assert.equal(find(t, "app/new.js").desc, "app: more");
  assert.equal(find(t, "lib/a.js").lastSubject, "initial import");
  const again = await r.tree();
  assert.equal(again.version, t.version, "cached");
  assert.equal(again.stale, false);
  assert.deepEqual(again.nodes.map((n) => n.id), t.nodes.map((n) => n.id));
  await r.treeSettled();
});

test("reader.pathLog: the commits of one path, bad paths refused", { skip: !has }, async () => {
  const r = createReader(repo);
  const l = await r.pathLog("app/main.js");
  assert.deepEqual(l.commits.map((c) => c.subject), ["app: more", "initial import"]);
  assert.ok(Math.abs(l.commits[0].at - Date.now()) < 120000);
  assert.deepEqual((await r.pathLog("lib")).commits.map((c) => c.subject), ["initial import"]);
  await assert.rejects(() => r.pathLog("../x"), { code: "bad-path" });
});
