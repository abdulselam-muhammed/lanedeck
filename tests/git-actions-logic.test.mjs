// The pure rules of the Git graph's actions (server/git/actions-logic.mjs): request validation, the repository blockers, the exact
// argv of every action, the safety net and the failure classification.
//   node --test tests/git-actions-logic.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIONS, QUICK, assertSafe, blockerOf, buildSteps, classifyFailure, cleanBody, cleanGitOutput, cleanMessage, commitMessage, display, plainPath, plainRefName, plainRemote, repoBlocker, splitRemoteBranch, validateRequest } from "../server/git/actions-logic.mjs";

const SHA = "a".repeat(40);
const clean = { bare: false, detached: false, op: null, locked: false, conflicted: 0, branch: "main", dirty: { staged: 0, unstaged: 0, untracked: 0 }, upstream: { remote: "origin", ref: "refs/heads/main", name: "origin/main" }, hasOrigin: true, stashes: 0, remotes: ["origin"] };
const ok = (body) => { const r = validateRequest({ confirm: [], ...body }); assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const bad = (body, error) => { const r = validateRequest({ confirm: [], ...body }); assert.equal(r.ok, false); if (error) assert.equal(r.error, error); };

test("names, remotes and messages", () => {
  for (const n of ["main", "feat/x", "v1.2.3", "alice/fix-1", "ü-name"]) assert.equal(plainRefName(n), true, n);
  for (const n of ["", "-x", "--force", "HEAD", "a b", "a\tb", "a\nb", "refs/heads/x", "x@{1}", "x".repeat(201), null, 5, {}]) assert.equal(plainRefName(n), false, String(n));
  for (const r of ["origin", "up-stream", "my.remote", "a/b"]) assert.equal(plainRemote(r), true, r);
  for (const r of ["-o", "", "a b", "../x", "x".repeat(101), "."]) assert.equal(plainRemote(r), r === "." ? true : false, r);
  assert.equal(cleanMessage(undefined, 10), null);
  assert.equal(cleanMessage("  ", 10), null);
  assert.equal(cleanMessage(" hi ", 10), "hi");
  assert.equal(cleanMessage("x".repeat(11), 10), false);
  assert.equal(cleanMessage("a\nb", 10), false);
  assert.equal(cleanMessage(3, 10), false);
});

test("validateRequest keeps only what an action needs", () => {
  assert.deepEqual(ok({ action: "fetch", junk: 1 }), { action: "fetch", dryRun: false, confirm: [] });
  assert.equal(ok({ action: "pull", branch: "main" }).branch, "main");
  bad({ action: "pull" }, "bad-request");
  bad({ action: "pull", branch: "-f" }, "bad-request");
  assert.equal(ok({ action: "push", branch: "main", setUpstream: true }).setUpstream, true);
  assert.equal(ok({ action: "push", branch: "main", setUpstream: "yes" }).setUpstream, false);
  assert.equal(ok({ action: "stash", branch: "main", message: " wip " }).message, "wip");
  bad({ action: "stash", branch: "main", message: "a\nb" }, "bad-message");
  const b = ok({ action: "branch", name: "feat", from: "HEAD", checkout: true });
  assert.deepEqual([b.name, b.from, b.checkout], ["feat", "HEAD", true]);
  bad({ action: "branch", name: "feat", from: "main" }, "bad-sha");
  bad({ action: "branch", name: "--orphan", from: "HEAD" }, "bad-name");
  assert.equal(ok({ action: "checkout", kind: "remote", name: "origin/x" }).kind, "remote");
  bad({ action: "checkout", kind: "file", name: "x" }, "bad-request");
  assert.equal(ok({ action: "tag", name: "v1", sha: "abcd", annotated: true, message: "one" }).message, "one");
  assert.equal(ok({ action: "tag", name: "v1", sha: "abcd", message: "ignored" }).message, null);
  bad({ action: "tag", name: "v1", sha: "abcd", annotated: true }, "bad-message");
  bad({ action: "tag", name: "v1", sha: "HEAD" }, "bad-sha");
  bad({ action: "delete", name: "-D" }, "bad-name");
  bad({ action: "reset" }, "bad-request");
  bad({ action: "rebase", branch: "main" }, "bad-request");
  assert.equal(validateRequest(null).ok, false);
  assert.equal(validateRequest([]).ok, false);
  // a real run carries the commands the user confirmed; a dry run does not need them
  assert.equal(validateRequest({ action: "fetch" }).ok, false);
  assert.equal(validateRequest({ action: "fetch", dryRun: true }).ok, true);
  assert.equal(validateRequest({ action: "fetch", confirm: [1] }).ok, false);
  assert.equal(validateRequest({ action: "fetch", confirm: ["a", "b", "c", "d", "e", "f"] }).ok, false);
});

test("the repository blockers come before everything", () => {
  assert.equal(repoBlocker(clean), null);
  assert.equal(repoBlocker({ ...clean, bare: true }), "bare");
  assert.equal(repoBlocker({ ...clean, locked: true }), "locked");
  assert.equal(repoBlocker({ ...clean, op: "merge" }), "op-merge");
  assert.equal(repoBlocker({ ...clean, op: "rebase" }), "op-rebase");
  assert.equal(repoBlocker({ ...clean, detached: true, branch: null }), "detached");
  assert.equal(repoBlocker({ ...clean, conflicted: 2 }), "conflicts");
  for (const a of ACTIONS) {
    assert.equal(blockerOf(a, { ...clean, op: "merge" }), "op-merge", a);
    assert.equal(blockerOf(a, { ...clean, detached: true }), "detached", a);
    assert.equal(blockerOf(a, { ...clean, locked: true }), "locked", a);
  }
});

test("per-action blockers", () => {
  assert.equal(blockerOf("fetch", clean), null);
  assert.equal(blockerOf("pull", clean), null);
  assert.equal(blockerOf("pull", { ...clean, upstream: null }), "no-upstream");
  assert.equal(blockerOf("pull", { ...clean, upstream: { remote: ".", ref: "refs/heads/dev" } }), "local-upstream");
  assert.equal(blockerOf("push", clean), null);
  assert.equal(blockerOf("push", { ...clean, upstream: null }), null); // offered with set-upstream
  assert.equal(blockerOf("push", { ...clean, upstream: null, hasOrigin: false }), "no-origin");
  assert.equal(blockerOf("push", clean, { setUpstream: true }), "has-upstream");
  assert.equal(blockerOf("stash", clean), "nothing-to-stash");
  assert.equal(blockerOf("stash", { ...clean, dirty: { staged: 0, unstaged: 0, untracked: 1 } }), null);
  assert.equal(blockerOf("pop", clean), "no-stash");
  assert.equal(blockerOf("pop", { ...clean, stashes: 1 }), null);
  assert.equal(blockerOf("pop", { ...clean, stashes: 1, dirty: { staged: 0, unstaged: 1, untracked: 0 } }), "dirty-pop");
  assert.equal(blockerOf("pop", { ...clean, stashes: 1, dirty: { staged: 0, unstaged: 0, untracked: 3 } }), null);
  assert.equal(blockerOf("checkout", clean, { kind: "local", name: "main" }), "is-current");
  assert.equal(blockerOf("checkout", clean, { kind: "remote", name: "main" }), null);
  assert.equal(blockerOf("delete", clean, { name: "main" }), "is-current");
  assert.equal(blockerOf("delete", clean, { name: "old" }), null);
});

test("splitRemoteBranch prefers the longest remote", () => {
  assert.deepEqual(splitRemoteBranch("origin/feat/x", ["origin"]), { remote: "origin", branch: "feat/x" });
  assert.deepEqual(splitRemoteBranch("up/stream/x", ["up", "up/stream"]), { remote: "up/stream", branch: "x" });
  assert.equal(splitRemoteBranch("other/x", ["origin"]), null);
  assert.equal(splitRemoteBranch("origin/", ["origin"]), null);
});

test("the exact argv of every action", () => {
  const argv = (p, s = clean, f = {}) => buildSteps(p, s, f).map((x) => x.argv);
  assert.deepEqual(argv({ action: "fetch" }), [["fetch", "--all", "--prune"]]);
  assert.equal(buildSteps({ action: "fetch" }, clean)[0].timeout, 120e3);
  assert.deepEqual(argv({ action: "pull", branch: "main" }), [["pull", "--ff-only", "--no-rebase", "--no-autostash"]]);
  assert.deepEqual(argv({ action: "push", branch: "main" }), [["push", "origin", "refs/heads/main:refs/heads/main"]]);
  assert.deepEqual(argv({ action: "push", branch: "feat" }, { ...clean, upstream: { remote: "up", ref: "refs/heads/other" } }), [["push", "up", "refs/heads/feat:refs/heads/other"]]);
  assert.deepEqual(argv({ action: "push", branch: "feat", setUpstream: true }, { ...clean, upstream: null }), [["push", "--set-upstream", "origin", "refs/heads/feat:refs/heads/feat"]]);
  assert.throws(() => argv({ action: "push", branch: "feat", setUpstream: true }, clean), /state-changed/);
  assert.throws(() => argv({ action: "push", branch: "feat" }, { ...clean, upstream: null }), /state-changed/);
  assert.throws(() => argv({ action: "push", branch: "feat" }, { ...clean, upstream: { remote: "-x", ref: "refs/heads/a" } }), /state-changed/);
  assert.throws(() => argv({ action: "push", branch: "feat" }, { ...clean, upstream: { remote: "origin", ref: "refs/tags/a" } }), /state-changed/);
  assert.deepEqual(argv({ action: "stash", branch: "main", message: null }), [["stash", "push", "--include-untracked"]]);
  assert.deepEqual(argv({ action: "stash", branch: "main", message: "-m --all" }), [["stash", "push", "--include-untracked", "--message=-m --all"]]);
  assert.deepEqual(argv({ action: "pop", branch: "main" }), [["stash", "pop"]]);
  assert.deepEqual(argv({ action: "branch", name: "feat", from: "HEAD", checkout: false }, clean, { sha: SHA }), [["branch", "--no-track", "feat", SHA]]);
  assert.deepEqual(argv({ action: "branch", name: "feat", from: "abcd", checkout: true }, clean, { sha: SHA }), [["branch", "--no-track", "feat", SHA], ["switch", "--no-guess", "feat"]]);
  assert.throws(() => argv({ action: "branch", name: "feat", from: "HEAD" }, clean, { sha: "HEAD" }), /state-changed/);
  assert.deepEqual(argv({ action: "checkout", kind: "local", name: "feat" }), [["switch", "--no-guess", "feat"]]);
  assert.deepEqual(argv({ action: "checkout", kind: "remote", name: "origin/feat" }, clean, { remoteRef: { remote: "origin", branch: "feat" } }), [["switch", "--no-guess", "--track", "--create", "feat", "refs/remotes/origin/feat"]]);
  assert.deepEqual(argv({ action: "tag", name: "v1", annotated: false }, clean, { sha: SHA }), [["-c", "tag.gpgSign=false", "tag", "v1", SHA]]);
  assert.deepEqual(argv({ action: "tag", name: "v1", annotated: true, message: "one two" }, clean, { sha: SHA }), [["-c", "tag.gpgSign=false", "tag", "--annotate", "--message=one two", "v1", SHA]]);
  assert.deepEqual(argv({ action: "delete", name: "old" }), [["branch", "--delete", "old"]]);
});

test("no built command is ever destructive", () => {
  const cases = [
    [{ action: "fetch" }], [{ action: "pull", branch: "main" }], [{ action: "push", branch: "main" }],
    [{ action: "push", branch: "x", setUpstream: true }, { ...clean, upstream: null }], [{ action: "stash", branch: "main", message: "--force" }],
    [{ action: "pop", branch: "main" }], [{ action: "branch", name: "x", from: "HEAD", checkout: true }, clean, { sha: SHA }],
    [{ action: "checkout", kind: "local", name: "x" }], [{ action: "checkout", kind: "remote", name: "origin/x" }, clean, { remoteRef: { remote: "origin", branch: "x" } }],
    [{ action: "tag", name: "x", annotated: true, message: "-f" }, clean, { sha: SHA }], [{ action: "delete", name: "x" }],
  ];
  for (const [p, s = clean, f = {}] of cases) for (const st of buildSteps(p, s, f)) {
    assert.doesNotThrow(() => assertSafe(st.argv), display(st.argv));
    const j = st.argv.join(" ");
    assert.doesNotMatch(j, /(^| )(-f|-D|--force\S*|--hard|--amend|--discard-changes|reset|rebase|clean)( |$)/, j);
  }
  for (const a of [["reset", "--hard"], ["push", "--force"], ["push", "--force-with-lease"], ["push", "origin", "+refs/heads/a:refs/heads/a"], ["push", "origin", ":refs/heads/a"], ["branch", "-D", "x"], ["switch", "-f", "x"], ["switch", "--discard-changes", "x"], ["checkout", "x"], ["clean", "-fdx"], ["rebase", "main"], ["-c", "x=y", "reset"], ["commit", "--amend"], ["push", "--mirror"]]) {
    assert.throws(() => assertSafe(a), /refused/, a.join(" "));
  }
});

test("display quotes only what a shell would need", () => {
  assert.equal(display(["fetch", "--all", "--prune"]), "git fetch --all --prune");
  assert.equal(display(["stash", "push", "--message=two words"]), 'git stash push "--message=two words"');
  assert.equal(display(["tag", "--message=say \"hi\" $HOME"]), 'git tag "--message=say \\"hi\\" \\$HOME"');
  assert.equal(display(["push", "origin", "refs/heads/a:refs/heads/a"]), "git push origin refs/heads/a:refs/heads/a");
});

test("cleanGitOutput drops noise and secrets", () => {
  const raw = "remote: Enumerating objects: 5, done.\rremote: Counting objects: 100% (5/5)\nhint: do this\nTo https://alice:ghp_secret@github.com/x/y.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n";
  const s = cleanGitOutput(raw);
  assert.doesNotMatch(s, /ghp_secret|alice:|hint:|Enumerating|Counting/);
  assert.match(s, /https:\/\/\*\*\*@github.com/);
  assert.match(s, /\[rejected\]/);
  assert.ok(cleanGitOutput("x".repeat(5000)).length <= 800);
  assert.equal(cleanGitOutput(undefined), "");
});

test("classifyFailure", () => {
  const c = (action, err, code = 1) => classifyFailure(action, { code, err, out: "" });
  assert.equal(c("fetch", "", -2), "timeout");
  assert.equal(c("fetch", "", -1), "no-git");
  assert.equal(c("push", "fatal: could not read Username for 'https://github.com': terminal prompts disabled"), "auth");
  assert.equal(c("fetch", "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."), "auth");
  assert.equal(c("fetch", "fatal: unable to access 'https://x/': Could not resolve host: x"), "network");
  assert.equal(c("pull", "hint: ...\nfatal: Not possible to fast-forward, aborting."), "not-ff");
  assert.equal(c("push", " ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs"), "push-rejected");
  assert.equal(c("push", " ! [remote rejected] main -> main (protected branch hook declined)"), "remote-rejected");
  assert.equal(c("checkout", "error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt"), "would-overwrite");
  assert.equal(c("delete", "error: the branch 'x' is not fully merged."), "not-merged");
  assert.equal(c("checkout", "fatal: 'x' is already used by worktree at '/tmp/w'"), "in-worktree");
  assert.equal(c("branch", "fatal: a branch named 'x' already exists"), "exists");
  assert.equal(c("pop", "CONFLICT (content): Merge conflict in a.txt\nThe stash entry is kept in case you need it again."), "pop-conflict");
  assert.equal(c("stash", "fatal: Unable to create '/r/.git/index.lock': File exists."), "locked");
  assert.equal(c("tag", "something else"), "failed");
});

// ---------- the source control panel: stage, unstage, commit ----------

const MSG = "/tmp/lanedeck-commit-0123456789abcdef.txt";
const WINMSG = "C:/Users/alice/AppData/Local/Temp/lanedeck-commit-0123456789abcdef.txt";

test("paths and commit messages", () => {
  for (const p of ["a.txt", "src/x y.ts", "*.js", ":(top)x", "-f", "dir/ü.md"]) assert.equal(plainPath(p), true, p);
  for (const p of ["", "/etc/passwd", "C:/x", "../x", "a/../b", "a//b", "./a", "a\\b", "a\nb", "x".repeat(1001), null, 3]) assert.equal(plainPath(p), false, String(p));
  assert.equal(cleanBody(undefined), "");
  assert.equal(cleanBody("\n\nline one\r\nline two\t ok  \n\n"), "line one\nline two\t ok");
  assert.equal(cleanBody("a\u0000b"), false);
  assert.equal(cleanBody("x".repeat(20001)), false);
  assert.equal(cleanBody(5), false);
  assert.equal(commitMessage("Fix it", ""), "Fix it\n");
  assert.equal(commitMessage("Fix it", "why\nhow"), "Fix it\n\nwhy\nhow\n");
});

test("validateRequest: stage, unstage, commit", () => {
  assert.equal(QUICK.has("stage") && QUICK.has("unstage") && !QUICK.has("commit"), true);
  for (const a of ["stage", "unstage", "commit", "commitPush"]) assert.ok(ACTIONS.includes(a), a);
  // stage / unstage need no confirmation; a confirmation, when sent, is still checked
  assert.deepEqual(validateRequest({ action: "stage", paths: ["a.txt", "a.txt", "b/c.md"] }).value, { action: "stage", all: false, paths: ["a.txt", "b/c.md"], dryRun: false, confirm: null });
  assert.deepEqual(validateRequest({ action: "unstage", all: true }).value, { action: "unstage", all: true, dryRun: false, confirm: null });
  assert.equal(validateRequest({ action: "stage", all: true, confirm: [1] }).ok, false);
  bad({ action: "stage" }, "bad-path");
  bad({ action: "stage", paths: [] }, "bad-path");
  bad({ action: "stage", paths: ["../x"] }, "bad-path");
  bad({ action: "unstage", paths: ["/abs"] }, "bad-path");
  bad({ action: "stage", paths: Array.from({ length: 501 }, (_, i) => `f${i}`) }, "bad-path");
  // a commit always needs its confirmation, the branch and a one-line summary
  assert.equal(validateRequest({ action: "commit", branch: "main", summary: "x" }).ok, false);
  const c = ok({ action: "commit", branch: "main", summary: "  Say \"hi\" $HOME  ", description: "body\r\nline", amend: true, all: true, noVerify: true });
  assert.deepEqual(c, { action: "commit", branch: "main", summary: 'Say "hi" $HOME', description: "body\nline", message: 'Say "hi" $HOME\n\nbody\nline\n', dryRun: false, confirm: [] });
  bad({ action: "commit", branch: "main" }, "no-summary");
  bad({ action: "commit", branch: "main", summary: "   " }, "no-summary");
  bad({ action: "commit", branch: "main", summary: "two\nlines" }, "bad-summary");
  bad({ action: "commit", branch: "main", summary: "x".repeat(501) }, "bad-summary");
  bad({ action: "commit", branch: "main", summary: "ok", description: "a\u0007b" }, "bad-message");
  bad({ action: "commitPush", summary: "ok" }, "bad-request");
  assert.equal(ok({ action: "commitPush", branch: "main", summary: "ok" }).message, "ok\n");
});

test("blockers: stage, unstage, commit", () => {
  const d = (staged, unstaged, untracked) => ({ ...clean, sha: SHA, dirty: { staged, unstaged, untracked } });
  assert.equal(blockerOf("stage", d(0, 0, 0)), "nothing-to-stage");
  assert.equal(blockerOf("stage", d(1, 0, 0)), "nothing-to-stage");
  assert.equal(blockerOf("stage", d(0, 0, 1)), null);
  assert.equal(blockerOf("unstage", d(0, 2, 0)), "nothing-staged");
  assert.equal(blockerOf("unstage", d(1, 0, 0)), null);
  assert.equal(blockerOf("unstage", { ...d(1, 0, 0), sha: null }), "no-commits");
  assert.equal(blockerOf("commit", d(0, 3, 1)), "nothing-staged");
  assert.equal(blockerOf("commit", d(1, 0, 0)), null);
  assert.equal(blockerOf("commitPush", d(1, 0, 0)), null);
  assert.equal(blockerOf("commitPush", { ...d(1, 0, 0), upstream: null, hasOrigin: false }), "no-origin");
  assert.equal(blockerOf("commitPush", { ...d(1, 0, 0), upstream: { remote: ".", ref: "refs/heads/main" } }), "local-upstream");
  // the repository-wide reasons still come first (a merge, a conflict, a detached HEAD...)
  assert.equal(blockerOf("commit", { ...d(1, 0, 0), op: "merge" }), "op-merge");
  assert.equal(blockerOf("stage", { ...d(0, 1, 0), conflicted: 1 }), "conflicts");
  assert.equal(blockerOf("commit", { ...d(1, 0, 0), detached: true }), "detached");
});

test("the exact argv of stage, unstage, commit", () => {
  const argv = (p, s = clean, f = {}) => buildSteps(p, s, f).map((x) => x.argv);
  assert.deepEqual(argv({ action: "stage", all: true }), [["add", "-A"]]);
  assert.deepEqual(argv({ action: "stage", all: false, paths: ["a.txt"] }, clean, { paths: ["a.txt", "*.js"] }), [["--literal-pathspecs", "add", "--", "a.txt", "*.js"]]);
  assert.deepEqual(argv({ action: "unstage", all: true }), [["restore", "--staged", "--", "."]]);
  assert.deepEqual(argv({ action: "unstage", all: false, paths: ["new.txt"] }, clean, { paths: ["new.txt", "old.txt"] }), [["--literal-pathspecs", "restore", "--staged", "--", "new.txt", "old.txt"]]);
  assert.throws(() => argv({ action: "stage", all: false, paths: ["a"] }, clean, {}), /state-changed/);
  assert.deepEqual(argv({ action: "commit", branch: "main" }, clean, { messageFile: MSG }), [["commit", "-F", MSG]]);
  assert.equal(buildSteps({ action: "commit", branch: "main" }, clean, { messageFile: MSG })[0].timeout, 120e3);
  assert.deepEqual(argv({ action: "commitPush", branch: "main" }, clean, { messageFile: WINMSG }), [["commit", "-F", WINMSG], ["push", "origin", "refs/heads/main:refs/heads/main"]]);
  assert.deepEqual(argv({ action: "commitPush", branch: "feat" }, { ...clean, upstream: null }, { messageFile: MSG }), [["commit", "-F", MSG], ["push", "--set-upstream", "origin", "refs/heads/feat:refs/heads/feat"]]);
  assert.throws(() => argv({ action: "commit", branch: "main" }, clean, { messageFile: "/repo/COMMIT_EDITMSG" }), /state-changed/);
  assert.throws(() => argv({ action: "commit", branch: "main" }, clean, {}), /state-changed/);
  for (const [p, s, f] of [
    [{ action: "stage", all: true }, clean, {}], [{ action: "stage", all: false }, clean, { paths: ["-f", "--force"] }],
    [{ action: "unstage", all: true }, clean, {}], [{ action: "unstage", all: false }, clean, { paths: ["x"] }],
    [{ action: "commit", branch: "main" }, clean, { messageFile: MSG }], [{ action: "commitPush", branch: "main" }, clean, { messageFile: WINMSG }],
  ]) {
    for (const st of buildSteps(p, s, f)) {
      if (p.all === false && f.paths?.includes("-f")) assert.throws(() => assertSafe(st.argv), /refused/); // a file named "-f" is refused, not staged by force
      else assert.doesNotThrow(() => assertSafe(st.argv), display(st.argv));
    }
  }
});

test("assertSafe: restore only --staged, commit only -F <message file>, add only -A or paths", () => {
  const allowed = [
    ["add", "-A"], ["--literal-pathspecs", "add", "--", "a.txt", "b c.md"], ["restore", "--staged", "--", "."], ["--literal-pathspecs", "restore", "--staged", "--", "a.txt"],
    ["commit", "-F", MSG], ["commit", "-F", WINMSG],
  ];
  for (const a of allowed) assert.doesNotThrow(() => assertSafe(a), a.join(" "));
  const refused = [
    // restore: never the working tree, never without --staged, never from another source
    ["restore", "--", "a.txt"], ["restore", "a.txt"], ["restore", "--staged", "--worktree", "--", "a.txt"], ["restore", "--staged", "-W", "--", "a"], ["restore", "-W", "--staged", "--", "a"],
    ["restore", "--source=HEAD~1", "--staged", "--", "a"], ["restore", "--source", "HEAD", "--staged", "--", "a"], ["restore", "--staged"], ["restore", "--staged", "--"], ["restore", "--staged", "-p", "--", "a"],
    ["--literal-pathspecs", "restore", "--worktree", "--", "a"],
    // commit: never amend, skip the hooks, take everything, allow an empty commit, or a message file of its own
    ["commit", "--amend", "-F", MSG], ["commit", "--no-verify", "-F", MSG], ["commit", "-n", "-F", MSG], ["commit", "-a", "-F", MSG], ["commit", "--all", "-F", MSG],
    ["commit", "--allow-empty", "-F", MSG], ["commit", "--allow-empty-message", "-F", MSG], ["commit", "-m", "x"], ["commit", "-F", "COMMIT_EDITMSG"], ["commit", "-F", "/repo/msg.txt"],
    ["commit", "-F", MSG, "--author=bob <b@x>"], ["commit"], ["-c", "user.name=x", "commit", "--amend"],
    // add: never forced, patched, or with other options
    ["add", "-f", "--", "a"], ["add", "--force", "--", "a"], ["add", "-p"], ["add", "a.txt"], ["add", "-A", "-f"], ["add", "--chmod=+x", "--", "a"], ["add", "--"], ["stage", "a"],
    // the rest: still refused, also behind a global option
    ["--literal-pathspecs", "checkout", "--", "a"], ["--literal-pathspecs", "reset", "--", "a"], ["--literal-pathspecs", "clean", "-fd"], ["--literal-pathspecs", "rm", "--cached", "a"],
    ["--git-dir=/x", "status"], ["--work-tree=/x", "add", "-A"], ["-C", "/x", "add", "-A"], [], ["-c", "a=b"], "add -A", [1],
  ];
  for (const a of refused) assert.throws(() => assertSafe(a), /refused/, JSON.stringify(a));
});

test("classifyFailure: commit", () => {
  const c = (err, out = "") => classifyFailure("commit", { code: 1, err, out });
  assert.equal(c("\n*** Please tell me who you are.\n\nRun\n\n  git config --global user.email"), "no-identity");
  assert.equal(c("", "On branch main\nnothing to commit, working tree clean"), "nothing-staged");
  assert.equal(c("", "no changes added to commit (use \"git add\" and/or \"git commit -a\")"), "nothing-staged");
  assert.equal(c("lint failed: Could not resolve host in test fixture"), "commit-failed"); // a hook's words are not a network failure
  assert.equal(c("fatal: Unable to create '/r/.git/index.lock': File exists."), "locked");
  assert.equal(classifyFailure("commit", { code: -2, err: "", out: "" }), "timeout");
});
