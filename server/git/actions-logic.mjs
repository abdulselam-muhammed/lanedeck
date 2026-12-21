// The pure half of the Git graph's actions (server/git/actions.mjs runs them): which actions exist, what each one may receive,
// when the repository state forbids it, the exact git argument arrays it runs, and how a git failure is told to the user.
// No I/O here, so every rule is unit-tested (tests/git-actions-logic.test.mjs).
// Safety rules, on purpose and for good: nothing here ever builds reset, rebase, clean, amend, a force push (--force,
// --force-with-lease, a "+" refspec), `branch -D`, `checkout -f`, `switch --discard-changes`, a checkout of files, or anything that
// throws away a change in the working tree (no discard, no clean). `restore` exists only as `restore --staged` (unstage: the file
// itself is not touched), and `commit` only as `commit -F <lanedeck's message file>` (never --amend, --no-verify, --all, --allow-empty).
// Every name and message is a separate argv element (never a shell string), and a value that could read as an option is refused.

/** Every action, in toolbar / menu order. */
export const ACTIONS = ["fetch", "pull", "push", "stash", "pop", "branch", "checkout", "tag", "delete", "stage", "unstage", "commit", "commitPush"];
/** The ones that talk to a remote: a longer timeout, and the credential hint on an auth failure. */
export const NETWORK = new Set(["fetch", "pull", "push", "commitPush"]);
/** Run without a confirmation: each one is undone by the other (stage <-> unstage), and neither touches a file's content. */
export const QUICK = new Set(["stage", "unstage"]);
export const NET_TIMEOUT = 120e3;
export const LOCAL_TIMEOUT = 30e3;
/** A commit runs the repository's hooks (a linter, the tests...): they get time. */
export const COMMIT_TIMEOUT = 120e3;
/** At most this many paths in one stage / unstage. */
export const MAX_PATHS = 500;
/** The name of the commit message file lanedeck writes (outside the repository, deleted after the commit). */
export const MSG_FILE = /^lanedeck-commit-[0-9a-f]{16}\.txt$/;

const SHA = /^[0-9a-f]{4,40}$/i;
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const CTRL = /[\u0000-\u001f\u007f]/;

/** A branch or tag name worth asking git about: git's own `check-ref-format` has the final word (actions.mjs). */
export function plainRefName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 200 && !name.startsWith("-") && !CTRL.test(name) && !/\s/.test(name) && name !== "HEAD" && !name.startsWith("refs/") && !name.includes("@{");
}

/** A remote's name as `git remote` lists it (also refused when it could read as an option). */
export function plainRemote(name) {
  return typeof name === "string" && /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/.test(name) && !name.includes("..");
}

/** A path inside the repository as git writes it: "/" separators, relative, no `..`, no control characters (graph.mjs validRepoPath's rule). */
export function plainPath(p) {
  if (typeof p !== "string" || !p || p.length > 1000 || /[\u0000-\u001f\u007f\\]/.test(p) || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  return p.split("/").every((x) => x && x !== "." && x !== "..");
}

/** The description of a commit: several lines allowed (tabs too), CRLF made LF, blank lines around it dropped. "" when absent; false when not acceptable. */
export function cleanBody(m, max = 20000) {
  if (m == null) return "";
  if (typeof m !== "string") return false;
  const s = m.replace(/\r\n?/g, "\n").replace(/\s+$/, "").replace(/^\n+/, "");
  if (s.length > max || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(s)) return false;
  return s;
}

/** The whole commit message as git gets it: the summary, a blank line, the description. */
export function commitMessage(summary, body) {
  return body ? `${summary}\n\n${body}\n` : `${summary}\n`;
}

/** A one-line message (stash, annotated tag): no control characters, trimmed, capped. null when absent; false when not acceptable. */
export function cleanMessage(m, max) {
  if (m == null || m === "") return null;
  if (typeof m !== "string") return false;
  const s = m.trim();
  if (!s) return null;
  if (s.length > max || CTRL.test(s)) return false;
  return s;
}

/**
 * The request body of one action -> { ok: true, value } | { ok: false, error }. Only the fields an action needs are kept.
 * Every action that works on the current branch carries `branch`: the branch the user saw when they confirmed (refused if HEAD moved).
 */
export function validateRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad-request" };
  const a = body.action;
  if (!ACTIONS.includes(a)) return { ok: false, error: "bad-request" };
  const v = { action: a };
  const needBranch = () => { if (!plainRefName(body.branch)) return false; v.branch = body.branch; return true; };
  switch (a) {
    case "fetch": break;
    case "pull": case "pop":
      if (!needBranch()) return { ok: false, error: "bad-request" };
      break;
    case "push":
      if (!needBranch()) return { ok: false, error: "bad-request" };
      v.setUpstream = body.setUpstream === true;
      break;
    case "stash": {
      if (!needBranch()) return { ok: false, error: "bad-request" };
      const m = cleanMessage(body.message, 200);
      if (m === false) return { ok: false, error: "bad-message" };
      v.message = m;
      break;
    }
    case "branch": {
      if (!plainRefName(body.name)) return { ok: false, error: "bad-name" };
      v.name = body.name;
      if (body.from !== "HEAD" && !(typeof body.from === "string" && SHA.test(body.from))) return { ok: false, error: "bad-sha" };
      v.from = body.from;
      v.checkout = body.checkout === true;
      break;
    }
    case "checkout":
      if (body.kind !== "local" && body.kind !== "remote") return { ok: false, error: "bad-request" };
      if (!plainRefName(body.name)) return { ok: false, error: "bad-name" };
      v.kind = body.kind; v.name = body.name;
      break;
    case "tag": {
      if (!plainRefName(body.name)) return { ok: false, error: "bad-name" };
      if (!(typeof body.sha === "string" && SHA.test(body.sha))) return { ok: false, error: "bad-sha" };
      v.name = body.name; v.sha = body.sha;
      v.annotated = body.annotated === true;
      const m = cleanMessage(body.message, 500);
      if (m === false || (v.annotated && !m)) return { ok: false, error: "bad-message" };
      v.message = v.annotated ? m : null;
      break;
    }
    case "delete":
      if (!plainRefName(body.name)) return { ok: false, error: "bad-name" };
      v.name = body.name;
      break;
    case "stage": case "unstage":
      if (body.all === true) { v.all = true; break; }
      if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > MAX_PATHS || !body.paths.every(plainPath)) return { ok: false, error: "bad-path" };
      v.all = false;
      v.paths = [...new Set(body.paths)];
      break;
    case "commit": case "commitPush": {
      if (!needBranch()) return { ok: false, error: "bad-request" };
      const summary = cleanMessage(body.summary, 500);
      if (!summary) return { ok: false, error: summary === null ? "no-summary" : "bad-summary" };
      const desc = cleanBody(body.description);
      if (desc === false) return { ok: false, error: "bad-message" };
      v.summary = summary;
      v.description = desc;
      v.message = commitMessage(summary, desc);
      break;
    }
  }
  v.dryRun = body.dryRun === true;
  if (!v.dryRun && QUICK.has(a) && body.confirm == null) v.confirm = null; // stage / unstage: no confirmation (each undoes the other)
  else if (!v.dryRun) {
    // the commands the user saw in the confirmation; the run is refused when they would now be different
    if (!Array.isArray(body.confirm) || body.confirm.length > 5 || !body.confirm.every((s) => typeof s === "string" && s.length < 2000)) return { ok: false, error: "bad-request" };
    v.confirm = body.confirm;
  }
  return { ok: true, value: v };
}

/**
 * Why the repository as a whole refuses every action right now (null: it does not). `s` is the state from actions.mjs readState():
 * { bare, detached, op: "merge"|"rebase"|"cherry-pick"|"revert"|"bisect"|null, locked, conflicted }.
 * Fetch, too, waits: the rule is simple to state and a fetch can wait until the repo is back to normal.
 */
export function repoBlocker(s) {
  if (s.bare) return "bare";
  if (s.locked) return "locked";
  if (s.op) return `op-${s.op}`;
  if (s.detached) return "detached";
  if (s.conflicted > 0) return "conflicts";
  return null;
}

/**
 * Why `action` cannot run now (a reason code, the key git.act.why.<code>), or null. `p` are the validated params (optional: the
 * toolbar asks without them). `s`: readState() plus { upstream:{remote,ref}|null, hasOrigin, stashes, dirty:{staged,unstaged,untracked}, branch }.
 */
export function blockerOf(action, s, p = {}) {
  const r = repoBlocker(s);
  if (r) return r;
  const dirty = s.dirty ?? { staged: 0, unstaged: 0, untracked: 0 };
  switch (action) {
    case "pull":
      if (!s.upstream) return "no-upstream";
      if (s.upstream.remote === ".") return "local-upstream";
      return null;
    case "push":
      if (s.upstream?.remote === ".") return "local-upstream";
      if (!s.upstream && !s.hasOrigin) return "no-origin";
      if (s.upstream && p.setUpstream) return "has-upstream";
      return null;
    case "stash":
      return dirty.staged + dirty.unstaged + dirty.untracked === 0 ? "nothing-to-stash" : null;
    case "pop":
      if (!s.stashes) return "no-stash";
      return dirty.staged + dirty.unstaged > 0 ? "dirty-pop" : null;
    case "checkout":
      return p.kind === "local" && p.name === s.branch ? "is-current" : null;
    case "delete":
      return p.name === s.branch ? "is-current" : null;
    case "stage":
      return dirty.unstaged + dirty.untracked === 0 ? "nothing-to-stage" : null;
    case "unstage":
      if (dirty.staged === 0) return "nothing-staged";
      return s.sha ? null : "no-commits"; // restore --staged needs a HEAD to restore the index from
    case "commit":
      return dirty.staged === 0 ? "nothing-staged" : null;
    case "commitPush":
      if (dirty.staged === 0) return "nothing-staged";
      if (s.upstream?.remote === ".") return "local-upstream";
      if (!s.upstream && !s.hasOrigin) return "no-origin";
      return null;
    default:
      return null;
  }
}

/** The remote-tracking short name of a remote branch: "origin/feat-x" -> { remote: "origin", branch: "feat-x" } (the longest known remote wins). */
export function splitRemoteBranch(name, remotes) {
  const r = [...remotes].sort((a, b) => b.length - a.length).find((x) => name.startsWith(x + "/") && name.length > x.length + 1);
  return r ? { remote: r, branch: name.slice(r.length + 1) } : null;
}

/**
 * The git commands of one action, each { argv, timeout }, from validated params and the resolved facts `f` (actions.mjs looks them up):
 *   f.upstream {remote, ref}   the current branch's upstream (push, pull)
 *   f.sha                      the full commit id (branch, tag)
 *   f.remoteRef                for checkout of a remote branch: { remote, branch }
 * Throws when a fact that the action needs is missing or not of the expected shape (a bug or a moved repo, never a guess).
 */
export function buildSteps(p, s, f = {}) {
  const step = (argv, timeout = LOCAL_TIMEOUT) => ({ argv, timeout });
  const must = (ok) => { if (!ok) throw Object.assign(new Error("state-changed"), { code: "state-changed" }); };
  switch (p.action) {
    case "fetch":
      return [step(["fetch", "--all", "--prune"], NET_TIMEOUT)];
    case "pull":
      // --no-rebase and --no-autostash override any pull.rebase / merge.autoStash setting: a fast-forward or nothing
      return [step(["pull", "--ff-only", "--no-rebase", "--no-autostash"], NET_TIMEOUT)];
    case "push": {
      must(plainRefName(p.branch));
      if (p.setUpstream) {
        must(!s.upstream && s.hasOrigin);
        return [step(["push", "--set-upstream", "origin", `refs/heads/${p.branch}:refs/heads/${p.branch}`], NET_TIMEOUT)];
      }
      const u = f.upstream ?? s.upstream;
      must(u && plainRemote(u.remote) && /^refs\/heads\/[^\s:+^~?*[\\]+$/.test(u.ref ?? ""));
      // an explicit refspec with no "+": git refuses a non-fast-forward, and the push config of the remote is not consulted
      return [step(["push", u.remote, `refs/heads/${p.branch}:${u.ref}`], NET_TIMEOUT)];
    }
    case "stash":
      return [step(["stash", "push", "--include-untracked", ...(p.message ? [`--message=${p.message}`] : [])])];
    case "pop":
      return [step(["stash", "pop"])];
    case "branch": {
      must(typeof f.sha === "string" && FULL_SHA.test(f.sha));
      const out = [step(["branch", "--no-track", p.name, f.sha])];
      if (p.checkout) out.push(step(["switch", "--no-guess", p.name]));
      return out;
    }
    case "checkout":
      if (p.kind === "local") return [step(["switch", "--no-guess", p.name])];
      must(f.remoteRef && plainRemote(f.remoteRef.remote) && plainRefName(f.remoteRef.branch));
      return [step(["switch", "--no-guess", "--track", "--create", f.remoteRef.branch, `refs/remotes/${f.remoteRef.remote}/${f.remoteRef.branch}`])];
    case "tag":
      must(typeof f.sha === "string" && FULL_SHA.test(f.sha));
      // tag.gpgSign=false: a signing setting would turn even a light tag into one that waits for an editor or a passphrase
      return [step(p.annotated ? ["-c", "tag.gpgSign=false", "tag", "--annotate", `--message=${p.message}`, p.name, f.sha] : ["-c", "tag.gpgSign=false", "tag", p.name, f.sha])];
    case "delete":
      return [step(["branch", "--delete", p.name])];
    case "stage":
      if (p.all) return [step(["add", "-A"])];
      must(Array.isArray(f.paths) && f.paths.length > 0 && f.paths.every(plainPath));
      // literal pathspecs: a file called "*.js" or ":(top)x" is that file, never a pattern
      return [step(["--literal-pathspecs", "add", "--", ...f.paths])];
    case "unstage":
      if (p.all) return [step(["restore", "--staged", "--", "."])];
      must(Array.isArray(f.paths) && f.paths.length > 0 && f.paths.every(plainPath));
      return [step(["--literal-pathspecs", "restore", "--staged", "--", ...f.paths])];
    case "commit": case "commitPush": {
      must(typeof f.messageFile === "string" && MSG_FILE.test(f.messageFile.split("/").pop() ?? ""));
      const out = [step(["commit", "-F", f.messageFile], COMMIT_TIMEOUT)];
      if (p.action === "commitPush") out.push(...buildSteps({ action: "push", branch: p.branch, setUpstream: !s.upstream }, s, f));
      return out;
    }
    default:
      throw Object.assign(new Error("bad-request"), { code: "bad-request" });
  }
}

/** Never in an action, whatever the params: the last line of defence against a future edit. */
const FORBIDDEN = [/^--force/, /^-f$/, /^-D$/, /^--discard-changes$/, /^--hard$/, /^--mirror$/, /^-M$/, /^--amend$/, /^--no-verify$/, /^--allow-empty/, /^--worktree$/, /^-W$/, /^--source/];
const FORBIDDEN_CMD = new Set(["reset", "rebase", "clean", "checkout", "merge", "rm", "gc", "prune", "update-ref", "filter-branch", "reflog", "stage"]);
/** The only options allowed in front of the command (besides `-c key=value`). */
const GLOBAL_OK = new Set(["--literal-pathspecs"]);
export function assertSafe(argv) {
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) throw new Error("refused: not an argument list");
  let at = 0;
  while (argv[at] === "-c" || GLOBAL_OK.has(argv[at])) at += argv[at] === "-c" ? 2 : 1;
  const cmd = argv[at];
  if (!cmd || cmd.startsWith("-")) throw new Error(`refused: ${cmd ?? "no command"}`);
  if (FORBIDDEN_CMD.has(cmd)) throw new Error(`refused: git ${cmd}`);
  for (const a of argv) if (FORBIDDEN.some((r) => r.test(a))) throw new Error(`refused: ${a}`);
  const rest = argv.slice(at + 1);
  const dd = rest.indexOf("--");
  // restore: only ever "restore --staged -- <paths>": the index goes back to HEAD, the file in the working tree is never touched
  if (cmd === "restore" && !(dd === 1 && rest[0] === "--staged" && rest.length > 2)) throw new Error("refused: restore other than --staged");
  // add: "add -A" or "add -- <paths>"; never --force (ignored files), --patch, --chmod...
  if (cmd === "add" && !((rest.length === 1 && rest[0] === "-A") || (dd === 0 && rest.length > 1))) throw new Error("refused: add with options");
  // commit: only "commit -F <lanedeck's message file>": no --amend, --no-verify, -a/--all, --allow-empty, -n, an identity or a date
  if (cmd === "commit" && !(rest.length === 2 && rest[0] === "-F" && /^(\/|[A-Za-z]:\/)/.test(rest[1]) && MSG_FILE.test(rest[1].split("/").pop() ?? ""))) throw new Error("refused: commit other than -F <message file>");
  if (argv[at] === "push") for (const a of argv.slice(at + 1)) if (a.startsWith("+") || a.includes(":+") || a.startsWith(":")) throw new Error("refused: forced or deleting refspec");
  if (argv[at] === "branch" && argv.includes("--delete") && argv.some((a) => a === "--force" || a === "-D")) throw new Error("refused: force delete");
  return argv;
}

/** One command as the confirmation shows it: `git` and the arguments, quoted where a shell would need it (for reading only; it never runs through a shell). */
export function display(argv) {
  return ["git", ...argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, "\\$1")}"`))].join(" ");
}

/** git's message for the user: credentials in URLs removed, hint lines and progress noise dropped, capped. */
export function cleanGitOutput(text, max = 800) {
  const lines = String(text ?? "")
    .replace(/\r(?!\n)/g, "\n") // progress lines rewrite themselves with a bare CR
    .replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l && !/^hint:/.test(l) && !/^\s*\(use "git /.test(l) && !/^(remote: )?(Counting|Compressing|Enumerating|Receiving|Resolving|Writing|Unpacking|Total|Delta compression)\b/.test(l));
  let s = lines.slice(-12).join("\n");
  if (s.length > max) s = "…" + s.slice(s.length - max + 1);
  return s;
}

/** What went wrong, from git's output: a code with its own explanation (git.act.err.<code>). Auth comes first: its message names the remote too. */
export function classifyFailure(action, r) {
  if (r.code === -2) return "timeout";
  if (r.code === -1) return "no-git";
  const e = `${r.err ?? ""}\n${r.out ?? ""}`;
  if (action === "commit") {
    // a hook's own output can say anything (even "could not resolve host"): a failed commit is told as one, with that output below
    if (/Please tell me who you are|unable to auto-detect email|empty ident name/i.test(e)) return "no-identity";
    if (/index\.lock|Unable to create .*\.lock/i.test(e)) return "locked";
    if (/nothing (added )?to commit|no changes added to commit/i.test(e)) return "nothing-staged";
    return "commit-failed";
  }
  if (/terminal prompts disabled|could not read (Username|Password)|Authentication failed|Permission denied \(publickey|Host key verification failed|Invalid username or password|HTTP Basic: Access denied|returned error: 40[13]|denied to /i.test(e)) return "auth";
  if (/Could not resolve host|Couldn't resolve host|unable to access|Connection (timed out|refused)|Network is unreachable|Could not read from remote repository|does not appear to be a git repository/i.test(e)) return "network";
  if (/would be overwritten|Please commit your changes or stash them|untracked working tree files would be/i.test(e)) return "would-overwrite";
  if (action === "pull" && /Not possible to fast-forward|Diverging branches|not fast-forward|fatal: Not possible/i.test(e)) return "not-ff";
  if (action === "push" && /\[remote rejected\]|protected branch|pre-receive hook declined/i.test(e)) return "remote-rejected";
  if (action === "push" && /\[rejected\]|non-fast-forward|fetch first|failed to push some refs/i.test(e)) return "push-rejected";
  if (action === "delete" && /not fully merged/i.test(e)) return "not-merged";
  if (/already (used by|checked out at)|is already checked out/i.test(e)) return "in-worktree";
  if (/already exists/i.test(e)) return "exists";
  if (action === "pop" && /CONFLICT|conflict/.test(e)) return "pop-conflict";
  if (/index\.lock|Unable to create .*\.lock/i.test(e)) return "locked";
  return "failed";
}
