import { test } from "node:test";
import assert from "node:assert/strict";
import { branchOfRows, workDirOfRows, normalizeDir, agentBranch, gitBranchOf, _clearBranchCache } from "../server/agentbranch.mjs";

const row = (extra) => ({ type: "assistant", message: { content: [] }, ...extra });

test("the newest row's gitBranch wins; detached HEAD and empty values are skipped", () => {
  const rows = [row({ gitBranch: "main", cwd: "/work/app" }), row({ gitBranch: "feat/x", cwd: "/work/app-wt" }), row({ gitBranch: "HEAD" }), row({})];
  assert.deepEqual(branchOfRows(rows), { branch: "feat/x", cwd: "/work/app-wt" });
  assert.deepEqual(branchOfRows([row({ gitBranch: "" })]), { branch: null, cwd: null });
  assert.deepEqual(branchOfRows([]), { branch: null, cwd: null });
});

test("a worktree branch in the meta file beats the transcript", async () => {
  assert.equal((await agentBranch({ worktreeBranch: "wt/one" }, [row({ gitBranch: "main" })])).branch, "wt/one");
});

test("no gitBranch in the rows: git is asked about the cwd, once per minute", async () => {
  _clearBranchCache();
  let calls = 0;
  const fake = (bin, args, opts, cb) => { calls++; assert.deepEqual(args, ["-C", "/work/app", "branch", "--show-current"]); cb(null, "feat/y\n"); };
  assert.equal((await agentBranch({}, [row({ cwd: "/work/app" })], fake)).branch, "feat/y");
  assert.equal(await gitBranchOf("/work/app", fake), "feat/y");
  assert.equal(calls, 1);
});

test("unknown stays null: not a repo, detached, relative or missing cwd", async () => {
  _clearBranchCache();
  const fail = (b, a, o, cb) => cb(new Error("not a git repository"), "");
  const detached = (b, a, o, cb) => cb(null, "\n");
  assert.equal(await gitBranchOf("/work/nope", fail), null);
  assert.equal(await gitBranchOf("/work/detached", detached), null);
  assert.equal(await gitBranchOf("relative/dir", detached), null);
  assert.equal((await agentBranch({}, [row({})])).branch, null);
});

const tool = (name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] }, gitBranch: "main", cwd: "/work/app" });
const gitAt = (map, seen = []) => (bin, args, o, cb) => { seen.push(args[1]); map[args[1]] ? cb(null, map[args[1]] + "\n") : cb(new Error("x"), ""); };

test("an Edit path inside a worktree beats the row gitBranch", async () => {
  _clearBranchCache();
  const seen = [];
  const r = await agentBranch({}, [tool("Edit", { file_path: "/work/app-wt/src/a.mjs" })], gitAt({ "/work/app-wt/src": "fix/x" }, seen));
  assert.deepEqual(r, { branch: "fix/x", source: "work" });
  assert.equal(seen.length, 1);
});

test("git -C <dir> in a Bash command names the work dir", async () => {
  _clearBranchCache();
  const rows = [tool("Bash", { command: 'git -C "/work/app-wt" status && echo done' })];
  assert.deepEqual(await agentBranch({}, rows, gitAt({ "/work/app-wt": "fix/y" })), { branch: "fix/y", source: "work" });
});

test("cd /c/... POSIX paths become C:/... on Windows; relative paths are ignored", async () => {
  _clearBranchCache();
  const rows = [tool("Bash", { command: "cd /c/Users/me/app-wt && npm test" })];
  assert.deepEqual(await agentBranch({}, rows, gitAt({ "C:/Users/me/app-wt": "fix/z" }), true), { branch: "fix/z", source: "work" });
  assert.equal(workDirOfRows([tool("Bash", { command: "cd ../app-wt && ls" }), tool("Edit", { file_path: "src/a.mjs" })], true), null);
  assert.equal(normalizeDir("/c/Users/me", false), "/c/Users/me");
});

test("no evidence: the session's branch, marked as from the session", async () => {
  _clearBranchCache();
  assert.deepEqual(await agentBranch({}, [tool("Read", { file_path: "/work/other/a.txt" })]), { branch: "main", source: "session" });
  assert.deepEqual(await agentBranch({}, [row({})]), { branch: null, source: "session" });
});

test("meta.worktreeBranch still wins over the tool calls", async () => {
  assert.deepEqual(await agentBranch({ worktreeBranch: "wt/one" }, [tool("Edit", { file_path: "/work/app-wt/a.mjs" })]), { branch: "wt/one", source: "meta" });
});
