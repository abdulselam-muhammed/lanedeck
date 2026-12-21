import { test } from "node:test";
import assert from "node:assert/strict";
import { isInside, normPath, branchOfRows, workDirOfRows, normalizeDir, agentBranch, gitBranchOf, _clearBranchCache } from "../server/agentbranch.mjs";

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

test("paths compare resolved: slashes, case on Windows, trailing slash, subfolders", () => {
  assert.equal(isInside("C:/x/repo/src", "C:\\x\\repo", true), true);
  assert.equal(isInside("c:\\X\\Repo\\", "C:/x/repo", true), true);
  assert.equal(isInside("/work/app2", "/work/app", false), false);
  assert.equal(isInside("/Work/app", "/work/app", false), false);
  assert.equal(normPath("/a/b/../c/", false), "/a/c");
});

test("work in a subfolder of the session cwd, or the same folder written differently, is the session folder", async () => {
  _clearBranchCache();
  const never = (b, a, o, cb) => { assert.equal(a[2], "rev-parse"); cb(null, "C:/x/repo\n"); }; // only the toplevel check, same repo
  const sub = [{ ...tool("Edit", { file_path: "C:\\x\\repo\\src\\a.mjs" }), cwd: "C:/x/repo" }];
  assert.deepEqual(await agentBranch({}, sub, never, true), { branch: "main", source: "session" });
  const same = [{ ...tool("Bash", { command: "git -C C:\\X\\repo status" }), cwd: "C:/x/repo" }];
  assert.deepEqual(await agentBranch({}, same, never, true), { branch: "main", source: "session" });
});

test("unsure: commands or edits whose folder is unknown; read-only agents stay plain", async () => {
  _clearBranchCache();
  assert.deepEqual(await agentBranch({}, [tool("Bash", { command: "npm test" })]), { branch: "main", source: "session" });
  assert.deepEqual(await agentBranch({}, [tool("Bash", { command: "cd ../other && npm test" })]), { branch: "main", source: "unsure" });
  assert.deepEqual(await agentBranch({}, [tool("Bash", { command: "git -C sub status" })]), { branch: "main", source: "unsure" });
  assert.deepEqual(await agentBranch({}, [tool("Edit", { file_path: "src/a.mjs" })]), { branch: "main", source: "unsure" });
  assert.deepEqual(await agentBranch({}, [tool("Edit", { file_path: "/work/gone/a.mjs" })], gitAt({})), { branch: "main", source: "unsure" });
  assert.deepEqual(await agentBranch({}, [tool("Read", { file_path: "/work/app/a.mjs" }), tool("Grep", {})]), { branch: "main", source: "session" });
});

test("a git worktree nested in the session folder is its own work dir; a plain subfolder is not", async () => {
  _clearBranchCache();
  const run = (b, a, o, cb) => {
    const dir = a[1], q = a[2];
    if (q === "rev-parse") return cb(null, (dir.startsWith("/work/app/feature-wt") ? "/work/app/feature-wt" : "/work/app") + "\n");
    cb(null, dir.startsWith("/work/app/feature-wt") ? "feat/nested\n" : "main\n");
  };
  assert.deepEqual(await agentBranch({}, [tool("Edit", { file_path: "/work/app/feature-wt/src/a.mjs" })], run), { branch: "feat/nested", source: "work" });
  assert.deepEqual(await agentBranch({}, [tool("Edit", { file_path: "/work/app/src/a.mjs" })], run), { branch: "main", source: "session" });
});
