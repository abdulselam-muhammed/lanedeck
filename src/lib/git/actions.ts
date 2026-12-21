// The Git graph's actions, client side: the state the toolbar and menus are drawn from, and the two calls (a dry run that returns the
// exact commands, then the run of exactly those commands). Server: server/git/actions.mjs; rules: server/git/actions-logic.mjs.

export type ActionName = "fetch" | "pull" | "push" | "stash" | "pop" | "branch" | "checkout" | "tag" | "delete" | "stage" | "unstage" | "commit" | "commitPush";
export type ToolbarAction = "fetch" | "pull" | "push" | "stash" | "pop" | "branch";
/** The actions whose availability the state reports. */
export type StateAction = ToolbarAction | "stage" | "unstage" | "commit" | "commitPush";
export type GitState = {
  token: string;
  busy: boolean;
  bare: boolean;
  branch: string | null;
  sha: string | null;
  detached: boolean;
  op: string | null;
  locked: boolean;
  conflicted: number;
  dirty: { staged: number; unstaged: number; untracked: number };
  upstream: { remote: string; ref: string; name: string } | null;
  ahead: number;
  behind: number;
  remotes: string[];
  hasOrigin: boolean;
  stashes: number;
  stashTop: string | null;
  /** why each toolbar action is off (a git.act.why.* code), or null */
  blocked: Record<StateAction, string | null>;
  needsUpstream: boolean;
};
/** The params of one action (see validateRequest in server/git/actions-logic.mjs). */
export type ActionParams = {
  action: ActionName;
  branch?: string;
  setUpstream?: boolean;
  message?: string;
  name?: string;
  from?: string;
  checkout?: boolean;
  kind?: "local" | "remote";
  sha?: string;
  annotated?: boolean;
  /** stage / unstage: these repository paths, or everything */
  paths?: string[];
  all?: boolean;
  /** commit: the summary line and the description */
  summary?: string;
  description?: string;
};
export type ActionResult = { ok: true; action: ActionName; message: string; output: string };
/** A refusal or failure: `code` (git.act.why.* as "why.<x>", or git.act.err.*), the localized `message`, git's own words in `detail`. */
export class ActionError extends Error {
  code: string;
  detail: string;
  constructor(code: string, message: string, detail = "") {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const url = (pid: string) => `/api/p/${pid}/git/actions`;

export async function getGitState(pid: string): Promise<GitState> {
  const r = await fetch(url(pid), { cache: "no-store" });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ActionError(j?.error ?? "failed", j?.message || String(r.status));
  return j as GitState;
}

async function post<T>(pid: string, token: string, body: object): Promise<T> {
  const r = await fetch(url(pid), { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-lanedeck-git": token }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ActionError(j?.error ?? "failed", j?.message || String(r.status), j?.detail ?? "");
  return j as T;
}

/** The exact commands the action would run now (nothing runs). */
export const previewAction = (pid: string, token: string, p: ActionParams) => post<{ steps: string[] }>(pid, token, { ...p, dryRun: true });
/** Run the action; `confirm` are the commands the user saw (the server refuses if they would now differ). */
export const runAction = (pid: string, token: string, p: ActionParams, confirm: string[]) => post<ActionResult>(pid, token, { ...p, confirm });
/** Stage / unstage: no confirmation (each one undoes the other); the token, the lock and the server's checks still apply. */
export const runQuick = (pid: string, token: string, p: ActionParams) => post<ActionResult>(pid, token, p);

/** Is the upstream reachable, and did it move past the last fetch (GET /api/p/:p/git/remote, `git ls-remote`). */
export type RemoteCheck = { checked: boolean; ok?: boolean; upstream?: string; moved?: boolean; gone?: boolean; error?: string; message?: string; detail?: string };
export async function getRemote(pid: string, force = false): Promise<RemoteCheck> {
  const r = await fetch(`/api/p/${pid}/git/remote${force ? "?force=1" : ""}`, { cache: "no-store" });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ActionError(j?.error ?? "failed", j?.message || String(r.status));
  return j as RemoteCheck;
}
