// What a project folder's own git says about its GitHub repo and default branch, read at runtime (#106).
//   * repo: `owner/name` from the URL of remote "origin" (.git/config), for the GitHub https/ssh forms.
//   * default branch: the remote's, never the branch checked out locally: refs/remotes/origin/HEAD, else
//     `git ls-remote --symref origin HEAD` (short timeout), else the GitHub API through gh.
// The sync reader (detected) is what config.mjs puts behind project.repo / project.defaultBranch: the user's own value
// wins, this fills the gaps. It is cheap: a stat signature of .git/config, refs/remotes/origin/HEAD and packed-refs (the
// same idea as server/git/graph.mjs) decides whether anything is read again, and the network probe runs in the
// background, once per remote URL (a failure is retried after RETRY_MS). Listeners (onDetected) hear when a probe or a
// changed file gives a different answer, so the instances that copied the values can be rebuilt.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const BRANCH_RE = /^[\w][\w./-]{0,199}$/;
const CHECK_MS = 1500; // stat the three files at most this often per folder
const RETRY_MS = 10 * 60e3; // a probe that found nothing is tried again after this
const PROBE_MS = 8000;

const tools = { git: "git", gh: "gh" };
/** Set the git / gh executables (config.mjs calls it with the resolved paths). */
export function configureGit(t) { if (t?.git) tools.git = t.git; if (t?.gh) tools.gh = t.gh; }

/** `owner/name` from a GitHub remote URL (https, ssh, scp-like, with or without .git), else null (not GitHub, or malformed). */
export function parseGithubRemote(url) {
  const m = /(?:^|[@/.])github\.com(?::\d+)?[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? "").trim());
  if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") return null;
  return `${m[1]}/${m[2]}`;
}

/** The branch a `ref: refs/remotes/origin/<b>` file (origin/HEAD) points at, else null. */
export function parseOriginHead(text) {
  const m = /^ref:\s*refs\/remotes\/origin\/(\S+)\s*$/m.exec(String(text ?? ""));
  return m && BRANCH_RE.test(m[1]) && m[1] !== "HEAD" ? m[1] : null;
}

/** The default branch out of `git ls-remote --symref origin HEAD` output ("ref: refs/heads/main\tHEAD"), else null. */
export function parseLsRemote(text) {
  const m = /^ref:\s*refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(String(text ?? ""));
  return m && BRANCH_RE.test(m[1]) ? m[1] : null;
}

/** The url of [remote "origin"] in a git config text, else null. */
export function parseOriginUrl(text) {
  let inOrigin = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (sec) { inOrigin = sec[1].toLowerCase() === "remote" && sec[2] === "origin"; continue; }
    if (inOrigin) { const m = /^url\s*=\s*(.+)$/i.exec(line); if (m) return m[1].trim().replace(/^"(.*)"$/, "$1"); }
  }
  return null;
}

/** { dir: the git dir, common: the common git dir (they differ in a linked worktree) } of a work tree, or null when it is not a repo. */
function gitDirs(repoPath) {
  const dot = path.join(repoPath, ".git");
  let st;
  try { st = fs.statSync(dot); } catch { return null; }
  let dir = dot;
  if (st.isFile()) {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, "utf8"));
    if (!m) return null;
    dir = path.resolve(repoPath, m[1].trim());
  }
  let common = dir;
  try { const c = fs.readFileSync(path.join(dir, "commondir"), "utf8").trim(); if (c) common = path.resolve(dir, c); } catch { /* not a linked worktree */ }
  return { dir, common };
}
const stamp = (f) => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } };

const state = new Map(); // repoPath -> { sig, at, url, repo, head }
const probes = new Map(); // `${repoPath}\n${url}` -> { branch, from, at, running }
const listeners = new Set();
/** `fn(repoPath)` runs when the answer for a folder may have changed (a probe finished). Returns the remover. */
export function onDetected(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** The sync reading of a folder: { repo, defaultBranch, from, url } with null where git does not say. Never throws, never runs a process. */
export function detected(repoPath) {
  const none = { repo: null, defaultBranch: null, from: null, url: null };
  if (!repoPath || typeof repoPath !== "string") return none;
  const key = path.resolve(repoPath);
  let s = state.get(key);
  const now = Date.now();
  if (!s || now - s.at > CHECK_MS) {
    const d = gitDirs(key);
    if (!d) { state.delete(key); return none; }
    const files = [path.join(d.common, "config"), path.join(d.common, "refs", "remotes", "origin", "HEAD"), path.join(d.common, "packed-refs")];
    const sig = files.map(stamp).join("|");
    if (!s || s.sig !== sig) {
      let url = null, head = null;
      try { url = parseOriginUrl(fs.readFileSync(files[0], "utf8")); } catch { /* no config */ }
      try { head = parseOriginHead(fs.readFileSync(files[1], "utf8")); } catch { /* no origin/HEAD */ }
      s = { sig, at: now, url, repo: url ? parseGithubRemote(url) : null, head };
      state.set(key, s);
    } else s.at = now;
  }
  let defaultBranch = s.head, from = s.head ? "origin/HEAD" : null;
  if (!defaultBranch && s.url) {
    const p = probes.get(`${key}\n${s.url}`);
    if (p?.branch) { defaultBranch = p.branch; from = p.from; }
    if (!p || (!p.running && !p.branch && now - p.at > RETRY_MS)) void probe(key, s.url, s.repo);
  }
  return { repo: s.repo, defaultBranch, from, url: s.url };
}

const run = (bin, args, cwd, timeout) => new Promise((ok) => {
  try {
    const c = execFile(bin, args, { cwd, windowsHide: true, timeout, maxBuffer: 1 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } }, (e, out) => ok(e ? null : String(out)));
    c.on("error", () => ok(null));
  } catch { ok(null); }
});

/** Ask the remote for its default branch: ls-remote first, the GitHub API when that fails. Records the answer and tells the listeners. */
async function probe(key, url, repo) {
  const id = `${key}\n${url}`;
  const rec = { branch: null, from: null, at: Date.now(), running: true, done: null };
  probes.set(id, rec);
  let finish; rec.done = new Promise((r) => { finish = r; });
  try {
    const out = await run(tools.git, ["-C", key, "ls-remote", "--symref", "origin", "HEAD"], key, PROBE_MS);
    const b = out == null ? null : parseLsRemote(out);
    if (b) { rec.branch = b; rec.from = "ls-remote"; }
    else if (repo) {
      const g = await run(tools.gh, ["repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"], key, 12000);
      const n = g == null ? "" : g.trim();
      if (BRANCH_RE.test(n)) { rec.branch = n; rec.from = "gh"; }
    }
  } finally { rec.running = false; rec.at = Date.now(); finish(); }
  if (rec.branch) for (const fn of listeners) try { fn(key); } catch { /* a listener must not break the probe */ }
}

/** Like detected(), but waits for the network probe when git alone does not know the default branch (adding a project, the detect route). */
export async function detectNow(repoPath) {
  let d = detected(repoPath);
  if (d.defaultBranch || !d.url) return d;
  const key = path.resolve(repoPath);
  const id = `${key}\n${d.url}`;
  if (!probes.get(id)?.running) await probe(key, d.url, d.repo);
  else while (probes.get(id)?.running) await new Promise((r) => setTimeout(r, 50));
  d = detected(repoPath);
  return d;
}

/** Resolves when no background probe is running (tests, shutdown). */
export const settled = () => Promise.all([...probes.values()].map((p) => p.done)).then(() => {});

/** Forget everything read (tests; a project whose folder changed). */
export function forgetDetected() { state.clear(); probes.clear(); }
