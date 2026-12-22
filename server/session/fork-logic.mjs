// The pure rules of "Write the handoff automatically" (#126): the CLI arguments of the one fork run, its prompt, the parser of its
// stream-json output, the guard that compares the project folder before and after the run, and the one-run-per-project lock.
// No I/O here: server/session/fork.mjs runs it; tests/handoff-fork.test.mjs drives these with plain values.
//
// The run is ONE turn of the old session in a fork (`claude -p --resume <id> --fork-session`): the original transcript is left as
// it was, and the fork gets a new session id. What it may do is cut down to writing the handoff:
//   * `--restricted`: no command-running tools, the user's, project's and local settings files are ignored (so no allow rule or
//     permission mode from them applies), file tools confined to the working folder, bypassPermissions refused;
//   * `--tools Read,Write,Edit`: no other built-in tool exists in the run, and `--disallowedTools` names the rest again;
//   * `--permission-mode dontAsk` + `--permission-prompts none`: anything not pre-allowed is refused, nobody is asked;
//   * `--allowedTools`: Read, and Write / Edit of `.lanedeck/handoff.md` and `.lanedeck/map.md` only;
//   * `--strict-mcp-config` with no config: no MCP server.
// Whatever the CLI does, lanedeck checks the folder afterwards (changedFiles) and says loudly when anything else changed.

/** The only files the fork may change (relative to the project folder). */
export const ALLOWED_FILES = [".lanedeck/handoff.md", ".lanedeck/map.md"];
/** How long the one turn may take. */
export const FORK_TIMEOUT_MS = 5 * 60e3;
/** Built-in tools refused by name as well (the --tools list already leaves them out). */
export const FORK_DENY = ["Bash", "PowerShell", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "TodoWrite"];

/** The CLI arguments of the fork run. `prompts`: false for a CLI that does not know --permission-prompts. */
export function forkArgs({ sid, prompts = true }) {
  const allow = ["Read", ...ALLOWED_FILES.flatMap((f) => [`Write(./${f})`, `Edit(./${f})`])];
  return [
    "-p", "--resume", sid, "--fork-session",
    "--output-format", "stream-json", "--verbose",
    "--restricted",
    "--permission-mode", "dontAsk",
    ...(prompts ? ["--permission-prompts", "none"] : []),
    "--strict-mcp-config",
    "--tools", "Read,Write,Edit",
    "--allowedTools", allow.join(","),
    "--disallowedTools", FORK_DENY.join(","),
  ];
}

/** The handoff skill's instructions without their front matter (plugin/skills/handoff/SKILL.md). */
export const skillBody = (text) => String(text ?? "").replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "").trim();

/** The prompt of the fork's one turn (sent on stdin). `now`: the local date and time for the `Written:` line. */
export function forkPrompt({ skill, now }) {
  return [
    "lanedeck is running this one turn in a FORK of this session to write the handoff, because the user asked for it from the dashboard.",
    "Do only this: follow the handoff instructions below and write `.lanedeck/handoff.md`. If (and only if) the `> now:` line of `.lanedeck/map.md` is wrong, fix that line and its step.",
    "Do not change any other file. Do not run commands (you have no shell). Do not commit, stage or push. Do not start other work, even if the conversation above was in the middle of something.",
    `The current local date and time is ${now}; use it for the \`Written:\` line.`,
    "When the file is written, answer with one short line saying so.",
    "",
    "--- the handoff instructions (/lanedeck:handoff) ---",
    skill,
  ].join("\n");
}

/** "2026-12-22 14:05" in the server's local time. */
export function localStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const FILE_KEYS = ["file_path", "notebook_path", "path"];
/**
 * The tokens of one run, from the usage of each API response it got: { read (input + cache writes + cache reads), output }.
 * Not `total_cost_usd`: a `--fork-session` run starts from the parent's cost state, so that total includes the whole history of
 * the session it was forked from (#133: a turn of a few dollars showed as $346).
 */
export const turnTokens = (u) => (u && u.calls ? { read: u.input + u.cacheCreate + u.cacheRead, output: u.output, calls: u.calls } : null);

/**
 * The parser of the fork's stream-json output: the fork's session id, every file a tool was asked to touch (with the tool's
 * name), denials, the token usage of the run's own API responses (each message id counted once), and the final result (ok,
 * text, turns). Lines are fed as they come; a broken line is counted, not fatal.
 */
export function createForkParser() {
  let buf = "";
  const st = { sessionId: null, tools: [], denied: 0, bad: 0, result: null, usage: { input: 0, cacheCreate: 0, cacheRead: 0, output: 0, calls: 0 } };
  const seen = new Set();
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  function onEvent(j) {
    if (!j || typeof j !== "object") return;
    if (j.type === "system") {
      if (j.subtype === "init" && typeof j.session_id === "string" && !st.sessionId) st.sessionId = j.session_id;
      if (j.subtype === "permission_denied") st.denied++;
    } else if (j.type === "assistant" && Array.isArray(j.message?.content)) {
      // one API response can arrive as several events (one per content block) with the same id and usage: count it once
      const u = j.message.usage, id = typeof j.message.id === "string" ? j.message.id : null;
      if (u && typeof u === "object" && !(id && seen.has(id))) {
        if (id) seen.add(id);
        st.usage.input += n(u.input_tokens); st.usage.cacheCreate += n(u.cache_creation_input_tokens);
        st.usage.cacheRead += n(u.cache_read_input_tokens); st.usage.output += n(u.output_tokens); st.usage.calls++;
      }
      for (const b of j.message.content) {
        if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
        const input = b.input && typeof b.input === "object" ? b.input : {};
        const file = FILE_KEYS.map((k) => input[k]).find((v) => typeof v === "string" && v) ?? null;
        st.tools.push({ name: b.name.slice(0, 60), file: file ? file.slice(0, 500) : null });
        if (st.tools.length > 200) st.tools.shift();
      }
    } else if (j.type === "result") {
      st.result = {
        ok: j.subtype === "success" && !j.is_error,
        subtype: String(j.subtype ?? "").slice(0, 40),
        text: typeof j.result === "string" ? j.result.slice(0, 2000) : "",
        turns: Number.isInteger(j.num_turns) ? j.num_turns : null,
      };
      if (typeof j.session_id === "string" && !st.sessionId) st.sessionId = j.session_id;
    }
  }
  return {
    push(chunk) {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i).replace(/\r$/, "").trim();
        buf = buf.slice(i + 1);
        if (!l) continue;
        try { onEvent(JSON.parse(l)); } catch { st.bad++; }
      }
      if (buf.length > 16 << 20) { buf = ""; st.bad++; }
    },
    get state() { return st; },
  };
}

/** A path as the guard compares it: relative to the folder, "/" separators, lower case where the file system ignores case. */
export function relPath(root, p, { win = false } = {}) {
  const norm = (s) => String(s).replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root), f = norm(p);
  const cmp = (s) => (win ? s.toLowerCase() : s);
  const abs = /^([a-z]:\/|\/)/i.test(f);
  let rel;
  if (!abs) rel = f.replace(/^\.\//, "");
  else if (cmp(f) === cmp(r)) rel = "";
  else if (cmp(f).startsWith(cmp(r) + "/")) rel = f.slice(r.length + 1);
  else return { rel: f, outside: true };
  // resolve "a/../b" plainly; anything climbing out of the folder is outside
  const parts = [];
  for (const x of rel.split("/")) {
    if (!x || x === ".") continue;
    if (x === "..") { if (!parts.length) return { rel: f, outside: true }; parts.pop(); } else parts.push(x);
  }
  return { rel: parts.join("/"), outside: false };
}

/**
 * The guard: what changed in the folder during the run, and which of it was not allowed.
 *   before, after  { head, files: { [relPath]: signature } } (signature: "size:mtime", or null for a file that is gone)
 *   tools          [{ name, file }] from the parser (a write to a git-ignored file shows only here)
 * -> { changed: [relPath], unexpected: [relPath], headMoved }
 */
export function changedFiles(before, after, tools = [], { root = "", win = false } = {}) {
  const key = (p) => (win ? p.toLowerCase() : p);
  const allowed = new Set(ALLOWED_FILES.map(key));
  const changed = new Map();
  const names = new Set([...Object.keys(before?.files ?? {}), ...Object.keys(after?.files ?? {})]);
  for (const n of names) if ((before?.files?.[n] ?? null) !== (after?.files?.[n] ?? null)) changed.set(key(n), n);
  for (const t of tools) {
    if (!t?.file || !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(t.name)) continue;
    const r = relPath(root, t.file, { win });
    changed.set(r.outside ? `outside:${r.rel}` : key(r.rel), r.outside ? r.rel : r.rel);
  }
  const list = [...changed.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return {
    changed: list.map(([, n]) => n),
    unexpected: list.filter(([k]) => !allowed.has(k)).map(([, n]) => n),
    headMoved: (before?.head ?? null) !== (after?.head ?? null),
  };
}

/** One run per project at a time. */
export function createRunLock() {
  const held = new Set();
  return {
    acquire(pid) { if (held.has(pid)) return false; held.add(pid); return true; },
    release(pid) { held.delete(pid); },
    busy: (pid) => held.has(pid),
  };
}

/** Why a run failed, from its exit and its stderr: a short code for the page (ns.fix.err.*). */
export function failureOf({ code, timedOut, stderr = "", result = null, spawnError = null }) {
  if (spawnError) return spawnError === "ENOENT" ? "cli_missing" : "spawn";
  if (timedOut) return "timeout";
  if (/unknown option|unrecognized option|error: option/i.test(stderr)) return "cli_too_old";
  if (/no conversation found|session .* not found/i.test(stderr)) return "no_conversation";
  if (result && !result.ok) return "model_error";
  if (code !== 0) return "exited";
  return null;
}
