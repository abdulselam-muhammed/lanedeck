// A project's repo and default branch come from its own git at runtime (#106): URL forms, the detection order, the user's value
// winning, and a settings change reaching the running instances (inbox, PR board) with no restart and no leaked timer/watcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { parseGithubRemote, parseOriginHead, parseOriginUrl, parseLsRemote, detected, detectNow, forgetDetected, settled, configureGit } from "../server/projectgit.mjs";
import { tipFailure } from "../server/branchfail.mjs";

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `ld-${n}-`));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
/** Remove a temp folder once git is done with it (Windows refuses while a process still has it as its cwd). */
const cleanup = async (root) => { await settled(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a temp folder a git process still holds on Windows: the OS cleans it */ } };
configureGit({ gh: path.join(os.tmpdir(), "ld-no-such-gh") }); // a test never asks GitHub
/** Make the GitHub URL of the demo repo resolve to the local bare repo (git's own insteadOf), so no test touches the network. */
const viaLocal = (work, bare) => git(work, "config", `url.${bare.split(path.sep).join("/")}.insteadOf`, "https://github.com/alice/demo-app.git");
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** A bare "origin" whose HEAD is main, and a work tree cloned-by-hand from it that sits on another branch (wip/x) with NO origin/HEAD. */
function demoRepo() {
  const root = tmp("pg");
  const bare = path.join(root, "origin.git"), work = path.join(root, "work");
  fs.mkdirSync(bare); git(bare, "init", "--bare", "-b", "main");
  fs.mkdirSync(work); git(work, "init", "-b", "main");
  fs.writeFileSync(path.join(work, "a.txt"), "a");
  git(work, "add", "."); git(work, ...ID, "commit", "-m", "one");
  git(work, "remote", "add", "origin", bare); git(work, "push", "origin", "main");
  git(work, "checkout", "-b", "wip/x");
  return { root, bare, work };
}

test("parseGithubRemote: https, ssh, scp-like, .git suffix, ports; not other hosts", () => {
  for (const u of ["https://github.com/alice/demo-app.git", "https://github.com/alice/demo-app", "https://user@github.com/alice/demo-app.git", "git@github.com:alice/demo-app.git", "git@github.com:alice/demo-app", "ssh://git@github.com/alice/demo-app.git", "ssh://git@ssh.github.com:443/alice/demo-app.git", "https://github.com/alice/demo-app/", " https://GitHub.com/alice/demo-app.git \n"]) assert.equal(parseGithubRemote(u), "alice/demo-app", u);
  assert.equal(parseGithubRemote("https://github.com/a.b/c_d.js.git"), "a.b/c_d.js");
  for (const u of ["https://gitlab.com/alice/demo-app.git", "git@bitbucket.org:alice/demo-app.git", "https://notgithub.com/alice/demo-app", "C:/code/origin.git", "/srv/git/demo.git", "", null, undefined, "https://github.com/alice"]) assert.equal(parseGithubRemote(u), null, String(u));
});

test("parseOriginUrl, parseOriginHead, parseLsRemote", () => {
  const cfg = '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/x/y.git\n[remote "origin"]\n\turl = git@github.com:alice/demo-app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n';
  assert.equal(parseOriginUrl(cfg), "git@github.com:alice/demo-app.git");
  assert.equal(parseOriginUrl("[core]\n\tbare = false\n"), null);
  assert.equal(parseOriginHead("ref: refs/remotes/origin/main\n"), "main");
  assert.equal(parseOriginHead("ref: refs/remotes/origin/release/1.2\n"), "release/1.2");
  assert.equal(parseOriginHead("abc123\n"), null);
  assert.equal(parseLsRemote("ref: refs/heads/trunk\tHEAD\n0123456789abcdef\tHEAD\n"), "trunk");
  assert.equal(parseLsRemote("0123456789abcdef\tHEAD\n"), null);
});

test("detection order: origin/HEAD first; without it ls-remote; never the branch checked out locally", async () => {
  const { root, work } = demoRepo();
  try {
    forgetDetected();
    const first = detected(work);
    assert.equal(first.defaultBranch, null, "no origin/HEAD yet: the sync reader does not guess");
    assert.equal(first.repo, null, "a local path is not a GitHub remote");
    const d = await detectNow(work);
    assert.equal(d.defaultBranch, "main", "the remote's HEAD via ls-remote, not wip/x");
    assert.equal(d.from, "ls-remote");
    assert.equal(detected(work).defaultBranch, "main");
    // origin/HEAD, once it exists, is read without any process, and changing it is noticed (stat signature)
    git(work, "fetch", "origin"); git(work, "remote", "set-head", "origin", "main");
    await new Promise((r) => setTimeout(r, 1600));
    const d2 = detected(work);
    assert.equal(d2.defaultBranch, "main"); assert.equal(d2.from, "origin/HEAD");
    git(work, "branch", "dev", "main"); git(work, "push", "origin", "dev"); git(work, "remote", "set-head", "origin", "dev");
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(detected(work).defaultBranch, "dev");
  } finally { await cleanup(root); }
});

test("the repo is read from origin's URL, and a remote added later is picked up", async () => {
  const { root, bare, work } = demoRepo();
  try {
    forgetDetected();
    git(work, "remote", "remove", "origin");
    assert.deepEqual(detected(work), { repo: null, defaultBranch: null, from: null, url: null });
    viaLocal(work, bare);
    git(work, "remote", "add", "origin", "https://github.com/alice/demo-app.git");
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(detected(work).repo, "alice/demo-app");
  } finally { await cleanup(root); }
});

/** Load a fresh config module for a temp config file. */
async function loadConfig(file, tag) {
  process.env.LANEDECK_CONFIG = file;
  delete globalThis.__laneDeckConfig;
  return import(`../server/config.mjs?t=${tag}-${Date.now()}`);
}

test("effective value: the user's typed repo/branch win; empty ones fall back to git, then to main", async () => {
  const { root, bare, work } = demoRepo();
  const prev = process.env.LANEDECK_CONFIG, saved = globalThis.__laneDeckConfig;
  try {
    forgetDetected();
    viaLocal(work, bare);
    git(work, "remote", "set-url", "origin", "https://github.com/alice/demo-app.git");
    const file = path.join(root, "config.json");
    const write = (p) => fs.writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "demo", repoPath: work.replace(/\\/g, "/"), inboxDir: path.join(root, "inbox"), ...p }] }));
    write({});
    const cfg = await loadConfig(file, "eff");
    assert.equal(cfg.projectById("demo").repo, "alice/demo-app", "from origin's URL");
    assert.equal(cfg.projectById("demo").defaultBranch, "main", "no remote answer yet: main");
    await detectNow(work);
    assert.equal(cfg.projectById("demo").defaultBranch, "main", "the remote's HEAD, not wip/x");
    assert.equal(cfg.projectById("demo").repoSetting, null);
    write({ repo: "bob/other", defaultBranch: "release" });
    cfg.reloadConfig();
    const p = cfg.projectById("demo");
    assert.equal(p.repo, "bob/other"); assert.equal(p.defaultBranch, "release");
    assert.equal(p.repoSetting, "bob/other");
    assert.equal(cfg.publicConfig().projects[0].repo, "bob/other");
    write({});
    cfg.reloadConfig();
    assert.equal(cfg.projectById("demo").repo, "alice/demo-app", "clearing the field goes back to git");
    assert.ok(cfg.checkSettings({ projects: [{ id: "demo", defaultBranch: null }] }).ok, "an empty default branch is valid");
  } finally {
    if (prev === undefined) delete process.env.LANEDECK_CONFIG; else process.env.LANEDECK_CONFIG = prev;
    globalThis.__laneDeckConfig = saved;
    await cleanup(root);
  }
});

test("tipFailure: a 404 on a branch of a repo that answers is no-remote-branch; the rest stays unreachable / budget", async () => {
  const yes = async () => true, no = async () => false;
  const a = await tipFailure({ failed: true, notFound: true }, { branch: "wip/all-six", repo: "alice/demo-app", repoExists: yes });
  assert.equal(a.errorKind, "no-remote-branch");
  assert.match(a.error, /wip\/all-six/); assert.match(a.error, /alice\/demo-app/);
  assert.equal((await tipFailure({ failed: true, notFound: true }, { branch: "x", repo: "a/b", repoExists: no })).errorKind, "unreachable", "the repo itself is not found");
  assert.equal((await tipFailure({ failed: true }, { branch: "x", repo: "a/b", repoExists: yes })).errorKind, "unreachable");
  assert.equal((await tipFailure({ denied: true }, { branch: "x", repo: "a/b", repoExists: yes })).errorKind, "budget");
});

test("a saved change reaches the running inbox and PR board with no restart, and no timer or watcher is left behind", async () => {
  const { root, bare, work } = demoRepo();
  const prev = process.env.LANEDECK_CONFIG, saved = globalThis.__laneDeckConfig;
  // count what is alive: timers (set/clear), and fs.watch handles
  const alive = new Set();
  const real = { st: globalThis.setTimeout, si: globalThis.setInterval, ct: globalThis.clearTimeout, ci: globalThis.clearInterval, watch: fs.watch };
  const track = (set, clear) => (fn, ms, ...rest) => {
    const h = set(typeof fn === "function" ? (...a) => { if (set === real.st) alive.delete(h); return fn(...a); } : fn, ms, ...rest);
    alive.add(h);
    return h;
  };
  const untrack = (clear) => (h) => { alive.delete(h); return clear(h); };
  const watchers = new Set();
  let inboxMod = null;
  const intervals = () => [...alive].filter((h) => h?._repeat != null).length; // repeating timers only: one-shot timers come and go with every read
  try {
    forgetDetected();
    const file = path.join(root, "config.json");
    const inboxDir = path.join(root, "inbox"); fs.mkdirSync(inboxDir);
    const write = (p) => fs.writeFileSync(file, JSON.stringify({ tools: { gh: path.join(root, "no-such-gh") }, projects: [{ id: "demo", name: "demo", repoPath: work.replace(/\\/g, "/"), inboxDir, ...p }] }));
    write({});
    const cfg = await loadConfig(file, "live");
    inboxMod = await import(`../server/inbox.mjs?t=live-${Date.now()}`);
    const { makeBoard, createPrs } = await import(`../server/prs/board.mjs?t=live-${Date.now()}`);
    globalThis.setTimeout = track(real.st); globalThis.setInterval = track(real.si);
    globalThis.clearTimeout = untrack(real.ct); globalThis.clearInterval = untrack(real.ci);
    fs.watch = (...a) => { const w = real.watch(...a); watchers.add(w); const c = w.close.bind(w); w.close = () => { watchers.delete(w); return c(); }; return w; };
    syncBuiltinESMExports();

    const prs = createPrs({ root: path.join(root, "data"), firstId: "demo", projectOf: cfg.projectById });
    const i0 = inboxMod.getInbox("demo");
    await i0.quickSnapshot();
    assert.equal(i0.summary().branch, "main");
    assert.equal((await i0.branchAnswer(false)).errorKind, "no-repo", "no remote URL yet");
    assert.equal(prs.boardOf("demo")?.error ?? null, null);

    // 1) the user types a repo in Settings and saves: PUT -> reloadConfig -> reloaded()
    const baseTimers = intervals(), baseWatch = watchers.size;
    write({ repo: "alice/demo-app", defaultBranch: "release" });
    cfg.reloadConfig();
    assert.deepEqual(inboxMod.reconcileInstances(), ["demo"]); prs.reconcile();
    const i1 = inboxMod.getInbox("demo");
    assert.notEqual(i1, i0, "a new instance");
    assert.equal(i1.summary().branch, "release", "the new default branch is what the instance uses");
    const ans = await i1.branchAnswer(false);
    assert.notEqual(ans.errorKind, "no-repo", "the repo typed in Settings is used at once");
    assert.equal(ans.errorKind, "unreachable", "gh is missing here, so GitHub is unreachable: not 'no repo'");
    await i1.quickSnapshot();
    assert.ok(watchers.size <= baseWatch + 0, `no extra watcher (${watchers.size} vs ${baseWatch})`);
    assert.equal(intervals(), baseTimers + 1, "the inbox swapped one for one; only the PR board, which has a repo to poll now, added its local-refresh interval");

    // 2) the remote shows up in git (no save): the instance is rebuilt by the 15 s check
    write({});
    cfg.reloadConfig(); inboxMod.reconcileInstances();
    viaLocal(work, bare);
    git(work, "remote", "set-url", "origin", "https://github.com/alice/demo-app.git");
    await new Promise((r) => real.st(r, 1600));
    assert.deepEqual(inboxMod.reconcileInstances(), ["demo"]);
    assert.equal(cfg.projectById("demo").repo, "alice/demo-app");

    // 3) the project is removed: everything stops
    const inboxTimersWithProject = intervals();
    fs.writeFileSync(file, JSON.stringify({ tools: { gh: path.join(root, "no-such-gh") }, projects: [{ id: "other", name: "other", inboxDir }] }));
    cfg.reloadConfig(); inboxMod.reconcileInstances(); prs.reconcile();
    assert.equal(watchers.size, 0, "no watcher left");
    assert.ok(intervals() < inboxTimersWithProject, "the removed project's repeating timers are gone");
    assert.equal(inboxMod.getInbox("demo"), null);

    // a board stops cleanly: no poller survives stop()
    const P = { id: "b", repo: "alice/demo-app", repoPath: work, defaultBranch: "main", boardFiles: [], holds: {}, reviewers: [], reviewMarkers: { fail: [], ask: [], pass: [] }, me: null, gateCheck: null };
    const Board = makeBoard(P);
    const before = alive.size;
    const b = new Board({ dataRoot: path.join(root, "bdata") });
    b.start();
    assert.ok(alive.size >= before + 3, "start() set its pollers");
    b.stop();
    assert.equal(alive.size, before, "stop() cleared every one of them");
  } finally {
    inboxMod?.disposeAll(); // whatever failed above, no instance may keep the process alive
    globalThis.setTimeout = real.st; globalThis.setInterval = real.si; globalThis.clearTimeout = real.ct; globalThis.clearInterval = real.ci;
    fs.watch = real.watch; syncBuiltinESMExports();
    if (prev === undefined) delete process.env.LANEDECK_CONFIG; else process.env.LANEDECK_CONFIG = prev;
    globalThis.__laneDeckConfig = saved;
    for (const w of watchers) try { w.close(); } catch { /* closed */ }
    await cleanup(root);
  }
});
