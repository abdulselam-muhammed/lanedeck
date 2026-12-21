// The Git graph's actions: the few git commands that change a repository, run one at a time per repository, each one confirmed by
// the user with the exact commands first. The rules (which actions, their argv, when they are refused) are pure, in
// ./actions-logic.mjs; this file reads the repository state, looks up the facts an action needs, runs it and answers.
//   GET  /api/p/:p/git/actions   the state: { token, busy, branch, sha, detached, op, locked, conflicted, dirty, upstream, ahead,
//                                behind, remotes, hasOrigin, stashes, stashTop, blocked:{<action>: reason|null}, needsUpstream }
//   POST /api/p/:p/git/actions   { action, ...params, dryRun: true }  -> { steps: ["git ..."] }   (validates, runs nothing)
//                                { action, ...params, confirm: steps } -> { ok, action, message, output } | 4xx/5xx { error, message, detail? }
//   GET  /api/p/:p/git/remote[?force=1]   is the upstream reachable, and did it move? (`git ls-remote`, read only, cached 60 s)
//                                -> { checked, ok?, upstream?, moved?, error?, message?, detail? }
// A POST needs a JSON body and the state's token in `x-lanedeck-git` (the request guard of server/guard.mjs already refused other
// origins); `confirm` must equal the steps the run would take now, so what runs is exactly what the user saw. Stage and unstage
// (each one undoes the other) may run without `confirm`; they still go through the token, the lock and assertSafe().
// A commit writes its message to a file in the system temp folder (never in the repository, never through a shell), runs
// `git commit -F <file>` as the user's own git identity with the hooks as usual, and deletes the file afterwards.
// Nothing destructive exists here: no reset, rebase, clean, amend, force push, `branch -D`, forced checkout, checkout of files or
// discard of a change (actions-logic.mjs assertSafe() is the last check before every spawn). Network commands run with no prompt of
// any kind (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never, ssh BatchMode) and 120 s timeouts, so a missing credential fails fast.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./run.mjs";
import { parseStatus, parseStatusEntries, parseTrack, repoInfo } from "./graph.mjs";
import { ACTIONS, NETWORK, assertSafe, blockerOf, buildSteps, classifyFailure, cleanGitOutput, display, plainRemote, splitRemoteBranch, validateRequest } from "./actions-logic.mjs";
import { ts } from "../i18n/server.mjs";

const US = "\x1f";
const MAX_BODY = 16 * 1024;
const fail = (code, status = 400, detail) => Object.assign(new Error(code), { code, status, detail });

/** Which operation the repository is in the middle of (files git leaves in its own folder), or null. */
export function operationOf(gitDir) {
  const has = (f) => fs.existsSync(path.join(gitDir, f));
  if (has("rebase-merge") || has("rebase-apply")) return "rebase";
  if (has("MERGE_HEAD")) return "merge";
  if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (has("REVERT_HEAD")) return "revert";
  if (has("BISECT_LOG")) return "bisect";
  return null;
}

/** The state of the repository an action is judged against, read fresh (never from the graph caches). */
export async function readState(info) {
  const root = info.root;
  const [br, sha, st, remotes, stash] = await Promise.all([
    git(root, ["symbolic-ref", "-q", "--short", "HEAD"], { timeout: 8000 }),
    git(root, ["rev-parse", "--verify", "-q", "HEAD"], { timeout: 8000 }),
    info.bare ? Promise.resolve({ code: 0, out: "" }) : git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { timeout: 15000, maxBytes: 8 << 20 }),
    git(root, ["remote"], { timeout: 8000 }),
    git(root, ["stash", "list", "--format=%s"], { timeout: 8000, maxBytes: 1 << 20 }),
  ]);
  const branch = br.code === 0 ? br.out.trim() || null : null;
  const counts = st.code === 0 ? parseStatus(st.out) : { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const entries = st.code === 0 ? parseStatusEntries(st.out) : [];
  let upstream = null, ahead = 0, behind = 0;
  if (branch) {
    const u = await git(root, ["for-each-ref", "--format=%(upstream)%1f%(upstream:remotename)%1f%(upstream:remoteref)%1f%(upstream:track)", `refs/heads/${branch}`], { timeout: 8000 });
    const [full, remote, ref, track] = (u.code === 0 ? u.out.trim() : "").split(US);
    if (full && remote && ref) {
      upstream = { remote, ref, name: full.replace(/^refs\/(remotes|heads)\//, "") };
      ({ ahead, behind } = parseTrack(track));
    }
  }
  const remoteList = remotes.code === 0 ? remotes.out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
  const stashLines = stash.code === 0 ? stash.out.split(/\r?\n/).filter(Boolean) : [];
  return {
    bare: !!info.bare,
    branch,
    sha: sha.code === 0 ? sha.out.trim() || null : null,
    detached: !info.bare && !branch,
    op: operationOf(info.gitDir),
    locked: fs.existsSync(path.join(info.gitDir, "index.lock")),
    conflicted: counts.conflicted,
    dirty: { staged: counts.staged, unstaged: counts.unstaged, untracked: counts.untracked },
    upstream, ahead, behind,
    remotes: remoteList,
    hasOrigin: remoteList.includes("origin"),
    stashes: stashLines.length,
    stashTop: stashLines[0] ?? null,
    entries, // the changed files (stage / unstage check their paths against it); not sent to the page
  };
}

/** The file a commit message is written to: in the system temp folder, named after the message (so the dry run shows the same
 *  command as the run), with "/" separators (git takes them on Windows too, and the command reads plainly). */
export function messageFileOf(secret, message) {
  const h = crypto.createHash("sha256").update(`${secret}\0${message}`).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `lanedeck-commit-${h}.txt`).replace(/\\/g, "/");
}

/** The variables that make a network command fail at once instead of asking: no terminal prompt, no credential-manager window, ssh in batch mode (unless the user set their own ssh command). */
async function writeEnv(root) {
  const env = { GCM_INTERACTIVE: "never", GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };
  if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH) {
    const own = await git(root, ["config", "--get", "core.sshCommand"], { timeout: 5000 });
    if (own.code !== 0 || !own.out.trim()) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  return env;
}

const refExists = async (root, ref) => (await git(root, ["show-ref", "--verify", "--quiet", ref], { timeout: 8000 })).code === 0;
const refFormatOk = async (root, ref) => (await git(root, ["check-ref-format", ref], { timeout: 5000 })).code === 0;
async function commitOf(root, rev) {
  const r = await git(root, ["rev-parse", "--verify", "-q", `${rev}^{commit}`], { timeout: 8000 });
  if (r.code !== 0) throw fail("not-found", 404);
  return r.out.trim();
}

/** The facts an action needs beyond its params, looked up now; refuses a name git would refuse, or one that exists / does not,
 *  and a path to stage (unstage) that has no change to stage (is not staged). `secret` names the commit message file. */
async function factsOf(root, p, s, secret) {
  switch (p.action) {
    case "stage": {
      if (p.all) return {};
      const changed = new Set(s.entries.filter((e) => (e.x === "?" && e.y === "?") || (e.y !== " " && e.y !== "?")).map((e) => e.path));
      if (!p.paths.every((x) => changed.has(x))) throw fail("not-changed", 409);
      return { paths: p.paths };
    }
    case "unstage": {
      if (p.all) return {};
      const staged = new Map(s.entries.filter((e) => e.x !== " " && e.x !== "?").map((e) => [e.path, e]));
      const out = [];
      for (const x of p.paths) {
        const e = staged.get(x);
        if (!e) throw fail("not-staged", 409);
        out.push(x);
        if (e.x === "R" && e.oldPath) out.push(e.oldPath); // a staged rename: its old name goes back too, or a deletion stays staged
      }
      return { paths: [...new Set(out)] };
    }
    case "commit": case "commitPush": {
      const messageFile = messageFileOf(secret, p.message);
      const rel = path.relative(root, messageFile);
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw fail("bad-request"); // the temp folder inside the repository: never
      return { messageFile };
    }
    case "branch": {
      if (!(await refFormatOk(root, `refs/heads/${p.name}`))) throw fail("bad-name");
      if (await refExists(root, `refs/heads/${p.name}`)) throw fail("exists", 409);
      if (p.from === "HEAD" && !s.sha) throw fail("not-found", 404);
      return { sha: await commitOf(root, p.from === "HEAD" ? s.sha : p.from) };
    }
    case "tag": {
      if (!(await refFormatOk(root, `refs/tags/${p.name}`))) throw fail("bad-name");
      if (await refExists(root, `refs/tags/${p.name}`)) throw fail("exists", 409);
      return { sha: await commitOf(root, p.sha) };
    }
    case "checkout": {
      if (p.kind === "local") {
        if (!(await refExists(root, `refs/heads/${p.name}`))) throw fail("no-branch", 404);
        return {};
      }
      const rr = splitRemoteBranch(p.name, s.remotes);
      if (!rr || !(await refExists(root, `refs/remotes/${p.name}`))) throw fail("no-branch", 404);
      if (!(await refFormatOk(root, `refs/heads/${rr.branch}`))) throw fail("bad-name");
      if (await refExists(root, `refs/heads/${rr.branch}`)) throw fail("local-exists", 409);
      return { remoteRef: rr };
    }
    case "delete":
      if (!(await refExists(root, `refs/heads/${p.name}`))) throw fail("no-branch", 404);
      return {};
    default:
      return {};
  }
}

/** The repository's actions for every project. `projectOf(pid)` -> the project config; `invalidate(pid)` drops the graph caches. */
export function createGitActions({ projectOf, invalidate = () => {} }) {
  const token = crypto.randomBytes(18).toString("hex");
  const busy = new Set(); // repository roots with an action running

  async function infoOf(pid) {
    const P = projectOf(pid);
    if (!P?.repoPath) throw fail("no-repo", 404);
    const info = await repoInfo(P.repoPath);
    if (!info) throw fail("no-repo", 404);
    return info;
  }

  async function state(pid) {
    const info = await infoOf(pid);
    const s = await readState(info);
    const blocked = {};
    for (const a of ["fetch", "pull", "push", "stash", "pop", "branch", "stage", "unstage", "commit", "commitPush"]) blocked[a] = blockerOf(a, s);
    const rest = { ...s };
    delete rest.entries; // the file list stays on the server
    return { token, busy: busy.has(info.root), ...rest, blocked, needsUpstream: !s.upstream && s.hasOrigin && !!s.branch };
  }

  /** Is the current branch's upstream reachable, and has it moved past what we last fetched? `git ls-remote` (read only, no prompt). */
  const remoteCache = new Map(); // root -> { at, value }
  async function remote(pid, force = false) {
    const info = await infoOf(pid);
    const root = info.root;
    const s = await readState(info);
    const u = s.upstream;
    if (!u || u.remote === "." || !plainRemote(u.remote) || !/^refs\/heads\/[^\s:+^~?*[\\]+$/.test(u.ref)) return { checked: false };
    const key = `${root}|${u.remote}|${u.ref}`;
    const hit = remoteCache.get(key);
    if (!force && hit && Date.now() - hit.at < 60e3) return hit.value;
    const env = await writeEnv(root);
    const [r, local] = await Promise.all([
      git(root, ["ls-remote", "--quiet", u.remote, u.ref], { timeout: 20000, maxBytes: 1 << 16, env }),
      git(root, ["rev-parse", "--verify", "-q", `refs/remotes/${u.name}`], { timeout: 8000 }),
    ]);
    let value;
    if (r.code !== 0) {
      const code = classifyFailure("fetch", r);
      value = { checked: true, ok: false, upstream: u.name, error: code, message: ts(`git.act.err.${code}`), detail: cleanGitOutput(`${r.out}\n${r.err}`, 400) };
    } else {
      const line = r.out.split(/\r?\n/).find((l) => l.endsWith(`\t${u.ref}`));
      const there = line ? line.split("\t")[0] : null;
      const here = local.code === 0 ? local.out.trim() : null;
      value = { checked: true, ok: true, upstream: u.name, moved: !!there && there !== here, gone: !there };
    }
    remoteCache.set(key, { at: Date.now(), value });
    return value;
  }

  /** Validate, look up, build; with dryRun that is all. Otherwise hold the repository's lock and run the steps one by one. */
  async function act(pid, body) {
    const v = validateRequest(body);
    if (!v.ok) throw fail(v.error);
    const p = v.value;
    const info = await infoOf(pid);
    const root = info.root;
    if (!p.dryRun && busy.has(root)) throw fail("busy", 409);
    if (!p.dryRun) busy.add(root);
    try {
      const s = await readState(info);
      if (["pull", "push", "stash", "pop", "commit", "commitPush"].includes(p.action) && s.branch !== p.branch) throw fail("state-changed", 409);
      const why = blockerOf(p.action, s, p) ?? (p.action === "push" && !s.upstream && !p.setUpstream ? "no-upstream" : null);
      if (why) throw fail(`why.${why}`, 409);
      const f = await factsOf(root, p, s, token);
      let steps;
      try { steps = buildSteps(p, s, f); } catch (e) { throw fail(e.code || "state-changed", 409); }
      steps.forEach((x) => assertSafe(x.argv));
      const shown = steps.map((x) => display(x.argv));
      if (p.dryRun) return { steps: shown, staged: s.dirty.staged };
      if (p.confirm !== null && (shown.length !== p.confirm.length || shown.some((x, i) => x !== p.confirm[i]))) throw fail("state-changed", 409);

      const env = NETWORK.has(p.action) ? await writeEnv(root) : { GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };
      const outs = [];
      let changed = false;
      const committing = p.action === "commit" || p.action === "commitPush";
      // the message goes to git in a file, never through a shell or an argument: quotes, $, newlines and any script stay as typed
      if (committing) fs.writeFileSync(f.messageFile, p.message, { encoding: "utf8", mode: 0o600 });
      try {
        for (const [i, x] of steps.entries()) {
          const r = await git(root, assertSafe(x.argv), { timeout: x.timeout, maxBytes: 1 << 20, env });
          changed = true;
          outs.push(r.out, r.err); // git writes the reasons to stderr: they come last, where the cut keeps them
          if (r.code !== 0) {
            if (committing && i > 0) {
              // the commit is made; the push after it failed: say both, with the push's own reason
              const why = classifyFailure("push", r);
              throw Object.assign(fail("committed-not-pushed", why === "timeout" ? 504 : 409, cleanGitOutput(outs.join("\n"))), { msg: `${ts("git.act.err.committed-not-pushed")} ${ts(`git.act.err.${why}`)}` });
            }
            let code = classifyFailure(committing ? "commit" : p.action, r);
            if (code === "failed" && p.action === "pull") {
              // git's wording changes between versions: ask the graph itself whether the two histories diverged
              const [a, b] = await Promise.all([git(root, ["merge-base", "--is-ancestor", "HEAD", "@{u}"], { timeout: 8000 }), git(root, ["merge-base", "--is-ancestor", "@{u}", "HEAD"], { timeout: 8000 })]);
              if (a.code === 1 && b.code === 1) code = "not-ff";
            }
            // the branch was made, the switch to it was refused (local changes in the way): say both
            if (p.action === "branch" && x !== steps[0]) code = "created-not-switched";
            throw fail(code, code === "timeout" ? 504 : 409, cleanGitOutput(outs.join("\n")));
          }
        }
      } finally {
        if (committing) fs.rmSync(f.messageFile, { force: true });
        if (changed) invalidate(pid);
      }
      const vars = { branch: p.branch ?? "", name: p.name ?? "", upstream: s.upstream?.name ?? `origin/${p.branch ?? ""}`, n: f.paths?.length ?? 0, sha: "" };
      if (committing) {
        const h = await git(root, ["rev-parse", "--short", "HEAD"], { timeout: 8000 });
        vars.sha = h.code === 0 ? h.out.trim() : "";
      }
      const key = `git.act.done.${p.action}${(p.action === "stage" || p.action === "unstage") && p.all ? "All" : ""}`;
      return { ok: true, action: p.action, message: ts(key, vars), output: cleanGitOutput(outs.join("\n")) };
    } finally {
      if (!p.dryRun) busy.delete(root);
    }
  }

  const reply = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); resolve(null); } else parts.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8") || "null")); } catch { resolve(null); } });
    req.on("error", () => resolve(null));
  });
  /** The localized explanation of a refusal (git.act.why.*) or a failure (git.act.err.*); git's own words travel apart, in `detail`. */
  const message = (code) => ts(code.startsWith("why.") ? `git.act.${code}` : `git.act.err.${code}`);

  return {
    /** For the tests: the same as the routes, without HTTP. */
    state, act, remote, token,
    /** GET/POST /api/git/actions, GET /api/git/remote. Returns false for any other path. */
    async handle(req, res, url, pid) {
      if (url.pathname !== "/api/git/actions" && url.pathname !== "/api/git/remote") return false;
      try {
        if (url.pathname === "/api/git/remote") {
          if (req.method !== "GET") throw fail("bad-request", 405);
          return reply(res, 200, await remote(pid, url.searchParams.get("force") === "1")), true;
        }
        if (req.method === "GET") return reply(res, 200, await state(pid)), true;
        if (req.method !== "POST") throw fail("bad-request", 405);
        // A JSON body and the token: a plain HTML form cannot send either (the guard already refused foreign origins).
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) throw fail("bad-request", 415);
        const sent = Buffer.from(String(req.headers["x-lanedeck-git"] || ""));
        const want = Buffer.from(token);
        if (sent.length !== want.length || !crypto.timingSafeEqual(sent, want)) throw fail("bad-token", 403);
        const body = await readBody(req);
        return reply(res, 200, await act(pid, body)), true;
      } catch (e) {
        const code = typeof e.code === "string" && /^[\w.-]+$/.test(e.code) ? e.code : "failed";
        if (!e.status) console.error("git action", e);
        return reply(res, e.status || 500, { error: code, message: e.msg ?? message(code), ...(e.detail ? { detail: e.detail } : {}) }), true;
      }
    },
  };
}

export { ACTIONS };
