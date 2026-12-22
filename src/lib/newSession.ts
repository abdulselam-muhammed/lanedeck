// "New session" (#125), client side: which main session's dialog is open (a tiny module store, so a card, a table row, the
// critical banner or a toast can open the one dialog AppShell mounts), the calls, and the old -> new links the cards show.
// Server: server/session/newsession.mjs, server/session/oneclick.mjs.
import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "@/lib/settings";

export type NewSessionTarget = { pid: string; sid: string; name: string };
export type CheckStatus = "ok" | "warn" | "fail";
export type Check = { id: string; status: CheckStatus; key: string; vars: Record<string, string | number> };
export type ChecksReply = {
  session: { id: string; name: string; state: string; lastAt: number; tokens: number | null; coldCache: boolean; model: string | null } | null;
  checks: Check[];
  handoff: "ok" | "missing" | "stale";
  firstMessage: string;
  handoffCommand: string;
  mode: "desktop" | "terminal";
  cli: { found: boolean; auth?: CliAuth };
  /** The project's "write the handoff automatically" run, if one runs or ended within the hour (#126). */
  fork: ForkRun | null;
} & OneClickInfo;
/** One fork run (server/session/fork.mjs view()). */
export type ForkRun = {
  state: "running" | "done" | "failed";
  sid: string;
  startedAt: number;
  endedAt: number | null;
  forkId: string | null;
  tokens: { read: number; output: number; calls: number } | null;
  turns: number | null;
  error: string | null;
  detail: string | null;
  changed: string[];
  unexpected: string[];
  headMoved: boolean;
  handoff: { text: string; size: number; mtimeMs: number } | null;
  checks: ChecksReply | null;
  output: string;
  denied: number;
  timeoutMs: number;
};
/** A refusal or failure of a route: `code` is an ns.err.* key's tail. */
export class NewSessionError extends Error {
  constructor(public code: string, public detail = "") { super(code); }
}

let target: NewSessionTarget | null = null;
const subs = new Set<() => void>();
const set = (t: NewSessionTarget | null) => { target = t; subs.forEach((f) => f()); };
export const openNewSession = (t: NewSessionTarget) => set(t);
export const closeNewSession = () => set(null);
export const useNewSession = () => useSyncExternalStore((cb) => (subs.add(cb), () => void subs.delete(cb)), () => target, () => null);

const base = (pid: string) => `/api/p/${encodeURIComponent(pid)}/session`;
async function json<T>(r: Response): Promise<T> {
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new NewSessionError(j?.error ?? "failed", j?.detail ?? "");
  return j as T;
}
export async function getChecks(pid: string, sid: string): Promise<ChecksReply> {
  return json<ChecksReply>(await fetch(`${base(pid)}/checks?sid=${encodeURIComponent(sid)}`, { cache: "no-store" }));
}
/** POST with the CSRF token (the Settings write guard). */
export async function postSession<T>(pid: string, route: string, body: object): Promise<T> {
  const { csrf } = await api.csrf();
  return json<T>(await fetch(`${base(pid)}/${route}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) }));
}
export const openSession = (pid: string, sid: string) => postSession<{ ok: true; mode: "desktop" | "terminal" }>(pid, "open", { sid });

/** Copy text (from a click): the async clipboard, else a hidden textarea. Resolves false when neither worked. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not allowed here: fall back */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

/** Start "write the handoff automatically" for a session (#126). */
export const startFork = (pid: string, sid: string) => postSession<{ ok: true; run: ForkRun }>(pid, "handoff", { sid });
/** The project's fork run, if any. */
export async function getFork(pid: string): Promise<ForkRun | null> {
  return (await json<{ run: ForkRun | null }>(await fetch(`${base(pid)}/handoff`, { cache: "no-store" }))).run;
}

// ---------- the one-click flow (#133, server/session/oneclick.mjs) ----------
export type StepState = "pending" | "running" | "done" | "skipped" | "warn" | "failed";
export type RunStep = { id: string; state: StepState; key: string | null; vars: Record<string, string | number>; startedAt?: number; endedAt?: number };
export type RunResult = { name: string; to: string | null; surface: "desktop" | "terminal"; message: string | null; how: "desktop-session" | "desktop-unopened" | "desktop-folder" | "terminal"; hint: "paste" | "resume" | null; maybeOpen: boolean; noDesktop: boolean; folderOpened: boolean };
/** The claude CLI's sign-in state (server/session/cli-auth.mjs). */
export type CliAuth = { state: "checking" | "ok" | "logged_out" | "missing" | "unknown"; method: string | null; checkedAt: number | null };
export type OneClickRun = {
  state: "running" | "done" | "failed";
  sid: string;
  name: string;
  startedAt: number;
  endedAt: number | null;
  steps: RunStep[];
  error: string | null;
  vars: Record<string, string | number>;
  detail: string | null;
  git: { dirty: number; ahead: number; branch: string | null; upstream: string | null; noUpstream: boolean } | null;
  surface: "desktop" | "terminal" | null;
  surfaceFrom: "transcript" | "settings" | "platform" | null;
  result: RunResult | null;
  /** `claude --desktop --resume <id>`, when the new session is a Desktop one. */
  openCommand: string | null;
  /** `claude --resume <id>`: the same session in a terminal (run in the project folder). */
  terminalCommand: string | null;
};
/** The checks reply also carries what the one-click flow needs. */
export type OneClickInfo = { surface: "desktop" | "terminal"; surfaceFrom: "transcript" | "settings" | "platform"; suggestedName: string; run: OneClickRun | null };
export const startRun = (pid: string, sid: string, name: string) => postSession<{ ok: true; run: OneClickRun }>(pid, "start", { sid, name });
/** Open the made session in Desktop again (only the open step). */
/** Ask `claude auth status` again now (the answer also comes on the live channel). */
export const refreshCli = (pid: string) => postSession<{ cli: CliAuth }>(pid, "cli", {});
export const reopenRun = (pid: string, sid: string) => postSession<{ ok: true; run: OneClickRun }>(pid, "reopen", { sid });
export async function getRun(pid: string): Promise<OneClickRun | null> {
  return (await json<{ run: OneClickRun | null }>(await fetch(`${base(pid)}/start`, { cache: "no-store" }))).run;
}

/** One old -> new link: the old session `from` was continued in the session named `name`. `archived` / `deleted`: that new
 *  session is archived or deleted in Claude Desktop (the chip shows it muted; only the user undoes the link). */
export type SessionLink = { from: string; to: string | null; name: string; at: number; how: string | null; archived?: boolean; deleted?: boolean };
// the links of each project, fetched once per LINKS_MS and shared by every card of that project
const LINKS_MS = 30e3;
const links = new Map<string, { at: number; list: SessionLink[] }>();
const linkBusy = new Set<string>();
const linkSubs = new Set<() => void>();
let linkVersion = 0;
function loadLinks(pid: string, force = false) {
  const hit = links.get(pid);
  if (linkBusy.has(pid) || (!force && hit && Date.now() - hit.at < LINKS_MS)) return;
  linkBusy.add(pid);
  fetch(`${base(pid)}/links`, { cache: "no-store" })
    .then((r) => json<{ links: SessionLink[] }>(r))
    .then((j) => { links.set(pid, { at: Date.now(), list: j.links ?? [] }); linkVersion++; linkSubs.forEach((f) => f()); })
    .catch(() => { links.set(pid, { at: Date.now(), list: hit?.list ?? [] }); })
    .finally(() => linkBusy.delete(pid));
}
/** Fetch the project's links again (after a run ended). */
export const refreshLinks = (pid: string) => loadLinks(pid, true);
/** "Not continued (undo)": the link gets `undoneAt` on the server; the chip goes at once, then the list is read again. */
export async function undoLink(pid: string, from: string) {
  await postSession<{ ok: true }>(pid, "links/undo", { from });
  const hit = links.get(pid);
  if (hit) { links.set(pid, { ...hit, list: hit.list.filter((l) => l.from !== from) }); linkVersion++; linkSubs.forEach((f) => f()); }
  refreshLinks(pid);
}
/** "Open <name>": the link's new session in Claude Desktop. `maybeOpen`: Desktop said nothing (it may have it open already). */
export const openLinked = (pid: string, from: string) => postSession<{ ok: true; to: string; maybeOpen?: boolean }>(pid, "links/open", { from });
/** The link of one old session, or null. Renders null on the server and before the first fetch. */
export function useSessionLink(pid: string, sid: string): SessionLink | null {
  useSyncExternalStore((cb) => (linkSubs.add(cb), () => void linkSubs.delete(cb)), () => linkVersion, () => 0);
  const [mounted, setMounted] = useState(false); // the first client render matches the server's (no link yet)
  useEffect(() => { setMounted(true); if (pid && pid !== "other") loadLinks(pid); }, [pid]);
  return mounted ? links.get(pid)?.list.find((l) => l.from === sid) ?? null : null;
}
