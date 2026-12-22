// The pure rules of the one-click "New session" (#133): the steps a run goes through and which of them a set of checks needs,
// the surface the old session ran on (Claude Desktop or a terminal), the name of the new session, its first message, the exact
// CLI arguments of each launch, and the old -> new link store. No I/O here: server/session/oneclick.mjs runs it;
// tests/oneclick.test.mjs drives these with plain values.
//
// What Claude Code supports (checked against the CLI 2.1.333 help and code.claude.com, see the PR):
//   * `claude -p --session-id <uuid> -n <name>`   a new session with a known id and a display name; its first turn runs headless.
//   * `claude --desktop --resume <uuid>`           opens that CLI session in Claude Desktop (Claude subscription sign-in). It
//                                                  takes no prompt, so the first message is sent by the headless turn before.
//   * `claude --desktop`                           opens Desktop on the current folder (no session, no prompt): the fallback.
//   * `claude --session-id <uuid> -n <name> "<message>"` in a new terminal window: an interactive session whose first message
//                                                  is sent at once.

import { FIRST_MESSAGE } from "./logic.mjs";

/** The steps of a run, in order. Each is "pending" | "running" | "done" | "skipped" | "failed". */
export const STEPS = ["checks", "handoff", "secrets", "rules", "git", "create", "open", "link"];
/** How long the headless first turn may take. */
export const FIRST_TURN_TIMEOUT_MS = 5 * 60e3;
/** A name is cut to this many characters. */
export const NAME_MAX = 80;
/** The tools the headless first turn may use: read, search, and three read-only git commands. Nothing writes. */
export const FIRST_TURN_TOOLS = ["Read", "Glob", "Grep", "Bash"];
export const FIRST_TURN_ALLOW = ["Read", "Glob", "Grep", "Bash(git log *)", "Bash(git status *)", "Bash(git diff *)"];
export const FIRST_TURN_DENY = ["Write", "Edit", "MultiEdit", "NotebookEdit", "PowerShell", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "TodoWrite"];

/** A fresh step list: every step pending. */
export const freshSteps = () => STEPS.map((id) => ({ id, state: "pending", key: null, vars: {} }));

/**
 * What the checks (server/session/logic.mjs buildChecks) say the run has to do, and whether it may start at all.
 *   -> { stop: null | code, writeHandoff }   (the rules step decides on its own: rulesTargets)
 * A session that is still working is never left (stop "not_idle"); one waiting on a subagent may be left only when no fork is
 * needed (a fork needs an idle session).
 */
export function planOf({ session, checks, handoff }) {
  const byId = Object.fromEntries((checks ?? []).map((c) => [c.id, c]));
  const writeHandoff = handoff === "missing" || handoff === "stale";
  if (!session) return { stop: "unknown_session", writeHandoff };
  if (session.state === "run") return { stop: "not_idle", writeHandoff };
  if (session.state !== "idle" && writeHandoff) return { stop: "not_idle", writeHandoff };
  if (byId.handoff?.key === "ns.check.handoff.unsafe") return { stop: "handoff_unsafe", writeHandoff: false };
  return { stop: null, writeHandoff };
}

/**
 * What the rules step does, so that Claude Code sees the lanedeck block. Claude Code reads CLAUDE.md; it reads AGENTS.md only
 * when there is no CLAUDE.md (v2.1.277+, its AGENTS.md plugin on), and through an `@AGENTS.md` line in CLAUDE.md always
 * (code.claude.com/docs/en/memory#agents-md).
 *   CLAUDE.md exists                  -> it has the block, or imports an AGENTS.md that has it: nothing; else the block goes in
 *   no CLAUDE.md, AGENTS.md exists    -> the block into AGENTS.md if it lacks it, and a new CLAUDE.md holding only `@AGENTS.md`
 *                                        (also when the block was already there: #133, a second run made no CLAUDE.md)
 *   neither                           -> a new CLAUDE.md with the block
 * A symlinked file is never written, nor replaced by a new one. `files`: setupStatus().instructions.
 * -> { files (to get the block), create: false | "CLAUDE.md", importAgents, stuck (nothing can be written and no block is seen) }
 */
export function rulesTargets(files) {
  const f = (n) => (files ?? []).find((x) => x.name === n) ?? {};
  const claude = f("CLAUDE.md"), agents = f("AGENTS.md");
  const usable = (x) => !!x.exists && !x.symlink;
  const present = (x) => !!x.exists || !!x.symlink;
  const plan = (files, create = false, importAgents = false) => ({ files, create, importAgents, stuck: false });
  if (usable(claude)) return claude.hasBlock || (claude.importsAgents && agents.hasBlock) ? plan([]) : plan(["CLAUDE.md"]);
  if (present(claude)) {
    // a symlinked CLAUDE.md: left alone; AGENTS.md is the only file that may still get the block
    if (claude.hasBlock || agents.hasBlock) return plan([]);
    return usable(agents) ? plan(["AGENTS.md"]) : { ...plan([]), stuck: true };
  }
  if (usable(agents)) return plan(agents.hasBlock ? [] : ["AGENTS.md"], false, true);
  return plan(["CLAUDE.md"], "CLAUDE.md");
}

// ---------- the surface ----------
/** The first `entrypoint` a transcript records ("claude-desktop", "cli", "sdk-cli", "claude-vscode", ...), or null. */
export function entrypointOf(text) {
  const m = /"entrypoint"\s*:\s*"([A-Za-z0-9_.-]{1,40})"/.exec(String(text ?? ""));
  return m ? m[1] : null;
}
/**
 * Where the new session opens: the old session's own surface when the transcript says it (Desktop or the terminal CLI), else
 * the Settings choice (config context.newSession). -> { surface: "desktop" | "terminal", from: "transcript" | "settings" }
 */
export function surfaceOf(entrypoint, mode, platform = null) {
  // Claude Desktop runs on Windows and macOS only: anywhere else the next session is always a terminal one
  if (platform && platform !== "win32" && platform !== "darwin") return { surface: "terminal", from: "platform" };
  if (entrypoint === "claude-desktop") return { surface: "desktop", from: "transcript" };
  if (entrypoint === "cli") return { surface: "terminal", from: "transcript" };
  return { surface: mode === "terminal" ? "terminal" : "desktop", from: "settings" };
}
/** Does the CLI's error say Claude Desktop is not installed? (its wording is not documented: a loose match on both parts) */
export const desktopMissing = (detail) => {
  const d = String(detail ?? "");
  return /desktop/i.test(d) && /(not installed|isn'?t installed|could ?n[o']?t find|can'?t find|cannot find|not found|no such|download|install (the )?claude desktop)/i.test(d);
};

/** A model id that can be passed to `--model` (a plain id, never a placeholder like "<synthetic>"). */
export const modelArg = (m) => (typeof m === "string" && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{1,79}$/.test(m) ? m : null);

// ---------- the name ----------
/**
 * A name that is safe everywhere it goes (a CLI argument, a Windows command line, the first message): no control characters,
 * none of the characters cmd.exe reads inside quotes, no ";" (Windows Terminal's separator), single spaces, at most NAME_MAX.
 */
export function cleanName(s) {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  return String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069"%^&|<>!`;$\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX).trim();
}
/** The suggested name of the next session: "<old> (2)", or the next number when the old one already ends in "(n)". */
export function suggestName(old) {
  const base = cleanName(old) || "Session";
  const m = /^(.*?)\s*\((\d{1,4})\)$/.exec(base);
  const next = m ? `${m[1] || "Session"} (${Number(m[2]) + 1})` : `${base} (2)`;
  return next.length > NAME_MAX ? `${base.slice(0, NAME_MAX - 5).trim()} (2)` : next;
}

// ---------- the first message ----------
/**
 * The git state the new session is told about: { dirty, ahead, branch, upstream, noUpstream } or null. Only counts and names:
 * never a file content.
 */
export function gitNote(git) {
  if (!git) return null;
  const dirty = (git.dirty?.staged ?? 0) + (git.dirty?.unstaged ?? 0) + (git.dirty?.untracked ?? 0) + (git.conflicted ?? 0);
  const branch = git.detached ? null : git.branch ?? null;
  const noUpstream = !!branch && !git.upstream;
  const ahead = git.upstream ? git.ahead ?? 0 : 0;
  return dirty || ahead || noUpstream ? { dirty, ahead, branch, upstream: git.upstream?.name ?? null, noUpstream } : null;
}

/**
 * The first message of the new session: the standing instruction (read CLAUDE.md, the handoff, the map and the last 20 commits,
 * summarize first), the old session it continues, the uncommitted / unpushed state, and, for a headless first turn, that this
 * turn only reads.
 */
export function firstMessage({ oldName, oldId, git = null, headless = false }) {
  const lines = [FIRST_MESSAGE];
  const name = cleanName(oldName);
  lines.push(`This session continues the session ${name ? `'${name}' ` : ""}(id ${oldId}).`);
  const g = gitNote(git);
  if (g) {
    const parts = [];
    if (g.dirty) parts.push(`${g.dirty} uncommitted change${g.dirty === 1 ? "" : "s"} in the working tree`);
    if (g.ahead) parts.push(`${g.ahead} commit${g.ahead === 1 ? "" : "s"} on ${cleanName(g.branch)} not pushed to ${cleanName(g.upstream)}`);
    if (g.noUpstream) parts.push(`the branch ${cleanName(g.branch)} was never pushed`);
    lines.push(`Not saved yet: ${parts.join(", ")}. Committing and pushing them is the human's call: do not do it unless asked.`);
  }
  if (headless) lines.push("This first turn runs before the human joins: only read and summarize. Do not change any file, commit or push.");
  return lines.join("\n");
}

// ---------- the launch arguments ----------
/** The headless first turn: a new session with this id and name, the message on stdin, tools cut down to reading. */
export function firstTurnArgs({ sid, name, model = null, named = true, prompts = true }) {
  return [
    "-p", "--session-id", sid,
    ...(named && name ? ["-n", name] : []),
    ...(model ? ["--model", model] : []),
    "--output-format", "stream-json", "--verbose",
    // the restricted run's system prompt is not frozen into the session: Desktop renders its own when it continues it
    "--system-prompt-snapshot", "off",
    "--restricted",
    "--permission-mode", "dontAsk",
    ...(prompts ? ["--permission-prompts", "none"] : []),
    "--strict-mcp-config",
    "--tools", FIRST_TURN_TOOLS.join(","),
    "--allowedTools", FIRST_TURN_ALLOW.join(","),
    "--disallowedTools", FIRST_TURN_DENY.join(","),
  ];
}
/** Open a CLI session in Claude Desktop (no prompt, no other flags: the CLI refuses them with --desktop). */
export const desktopResumeArgs = (sid) => ["--desktop", "--resume", sid];
/** Open Claude Desktop on the folder only. */
export const desktopFolderArgs = () => ["--desktop"];
/** The interactive terminal session's flags before its first message (server/session/logic.mjs launchCommand adds the rest). */
export function terminalArgs({ sid, name, model = null }) {
  return ["--session-id", sid, ...(name ? ["-n", name] : []), ...(model ? ["--model", model] : [])];
}
/** Why the headless turn failed, from its exit and stderr: a short code (ns.one.err.*). `retry`: try once without that flag. */
export function firstTurnFailure({ code, timedOut = false, stderr = "", result = null, spawnError = null }) {
  if (spawnError) return { error: spawnError === "ENOENT" ? "cli_missing" : "spawn" };
  if (timedOut) return { error: "first_timeout" };
  if (/unknown option.*(?:--name|'-n')|unknown option '-n'/i.test(stderr)) return { error: "cli_too_old", retry: "name" };
  if (/unknown option.*permission-prompts/i.test(stderr)) return { error: "cli_too_old", retry: "prompts" };
  if (/unknown option|unrecognized option|error: option/i.test(stderr)) return { error: "cli_too_old" };
  if (/already in use|already exists/i.test(stderr)) return { error: "id_taken" };
  if (/not logged in|login|oauth|authenticat|api key/i.test(stderr) || (result && !result.ok && /login|oauth|authenticat|api key/i.test(result.text ?? ""))) return { error: "login" };
  if (result && !result.ok) return { error: "model_error" };
  if (code !== 0) return { error: "exited" };
  return { error: null };
}

// ---------- the old -> new link store ----------
/** At most this many entries are kept (the oldest drop off). */
export const LINKS_KEEP = 500;
/**
 * One entry of <config folder>/new-sessions.json `launches`. Older entries (#125) have no `to` / `name`.
 *   { at, project, from, to, name, mode (surface), how: "desktop-session" | "desktop-folder" | "terminal", undoneAt? }
 * `undoneAt`: the user said the old session was not continued after all ("Not continued (undo)"); the entry is kept as history.
 */
export function addLink(list, entry, keep = LINKS_KEEP) {
  const out = [...(Array.isArray(list) ? list : []), entry];
  return out.length > keep ? out.slice(-keep) : out;
}
/** The project's links, newest first, one per old session (its latest continuation), only those with a name. An old session
 *  whose latest continuation was undone has none (an older one does not come back). */
export function linksOf(list, project) {
  const seen = new Set();
  const out = [];
  for (const e of [...(Array.isArray(list) ? list : [])].reverse()) {
    if (!e || e.project !== project || typeof e.from !== "string" || typeof e.name !== "string" || !e.name || seen.has(e.from)) continue;
    seen.add(e.from);
    if (e.undoneAt) continue;
    out.push({ from: e.from, to: typeof e.to === "string" ? e.to : null, name: e.name, at: Number(e.at) || 0, how: e.how ?? null });
  }
  return out;
}
/**
 * "Not continued (undo)": the latest named continuation of `from` in the project gets `undoneAt` (nothing is deleted).
 * Returns { list, undone }: `undone` is false when that session has no link to undo (the list is then unchanged).
 */
export function undoLink(list, { project, from, at }) {
  const src = Array.isArray(list) ? list : [];
  for (let i = src.length - 1; i >= 0; i--) {
    const e = src[i];
    if (!e || e.project !== project || e.from !== from || typeof e.name !== "string" || !e.name) continue;
    if (e.undoneAt) return { list: src, undone: false };
    const out = [...src];
    out[i] = { ...e, undoneAt: at };
    return { list: out, undone: true };
  }
  return { list: src, undone: false };
}
