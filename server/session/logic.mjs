// The pure rules of "New session" (#125): the checks a main Claude Code session is judged by before the user leaves it for a
// fresh one, the parts of `.lanedeck/handoff.md` they read (its `Written:` line, its sections, a secret scan that reports line
// numbers only), and the exact command a launch runs on each OS (always an argument array, never a shell string built from
// input). No I/O here: server/session/newsession.mjs gathers the facts; tests/newsession.test.mjs drives these with plain values.

/** The first message of the new session: the dialog shows it, copies it, and a terminal launch passes it to `claude`. */
export const FIRST_MESSAGE = "Read CLAUDE.md, .lanedeck/handoff.md, .lanedeck/map.md and the last 20 commits. Summarize where we are and what's next before doing anything.";
/** What the user types in the old session to write the handoff (plugin/skills/handoff). */
export const HANDOFF_COMMAND = "/lanedeck:handoff";
/** The handoff's sections, in order (docs/PROTOCOL.md "handoff.md: the next session's notes"). A section with nothing is left out. */
export const HANDOFF_SECTIONS = ["Decisions", "Pitfalls", "How to verify", "Open questions"];
/** The handoff counts as current when it was written no earlier than this before the session's last activity (the session
 *  keeps writing its transcript for a moment after the file: the end of the turn, a last answer). */
export const FRESH_MARGIN_MS = 10 * 60e3;
/** Where the launch modes come from (config context.newSession). */
export const MODES = ["desktop", "terminal"];
/** At most one launch in this window, machine-wide. */
export const LAUNCH_GAP_MS = 5000;
/** The handoff is read up to this size (it is meant to be short). */
export const HANDOFF_MAX_BYTES = 256 << 10;

/** "45s", "12m", "3h 05m", "2d 4h": a short, language-neutral span. */
export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** The parts of a handoff the checks read: { written, sections (the known ones found, in order), missing, other }. */
export function parseHandoff(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let written = null;
  const found = new Set();
  let other = 0;
  for (const l of lines) {
    const w = /^\s*Written:\s*(\S.*)$/i.exec(l);
    if (w && written == null) written = w[1].trim().slice(0, 40);
    const h = /^##\s+(.+?)\s*#*\s*$/.exec(l);
    if (!h) continue;
    const known = HANDOFF_SECTIONS.find((s) => s.toLowerCase() === h[1].toLowerCase());
    if (known) found.add(known); else other++;
  }
  const sections = HANDOFF_SECTIONS.filter((s) => found.has(s));
  return { written, sections, missing: HANDOFF_SECTIONS.filter((s) => !found.has(s)), other };
}

// ---------- the secret scan ----------
// Shapes of well-known credentials, then "<name that sounds secret> = <value that looks like one>". Only the line number of a
// hit ever leaves this file; the value is never copied, logged or sent.
const SHAPES = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, // API keys of the sk- form
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/, // payment keys
  /\bAKIA[0-9A-Z]{16}\b/, // cloud access key ids
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/, // chat bot tokens
  /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/, // Telegram bot tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i, // credentials in a URL
];
const SECRET_NAME = /([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|_key|-key))["']?\s*[:=]\s*["']?([^\s"'`,;)]+)/gi;
/** A value that is a reference or a placeholder, not a secret: `${X}`, `$X`, `<your key>`, `process.env.X`, `***`, `xxx`. */
const PLACEHOLDER = /^(?:\$|<|\{|%|process\.env|env\.|os\.environ|\*+$|x+$|\.\.\.|none$|null$|true$|false$|undefined$|redacted$|changeme$)/i;
/** Does the value look like a secret (long enough, and not plain words)? */
const looksSecret = (v) => v.length >= 8 && !PLACEHOLDER.test(v) && (/\d/.test(v) || v.length >= 16) && !/^[a-z]+(?:-[a-z]+)*$/.test(v);

/** The 1-based numbers of the lines that look like they hold a secret (at most `max`). Never the values. */
export function secretLines(text, max = 50) {
  const out = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i];
    if (SHAPES.some((re) => re.test(l))) { out.push(i + 1); continue; }
    SECRET_NAME.lastIndex = 0;
    let m, hit = false;
    while (!hit && (m = SECRET_NAME.exec(l))) hit = looksSecret(m[2]);
    if (hit) out.push(i + 1);
  }
  return out;
}

// ---------- the checks ----------
/** One check: { id, status: "ok" | "warn" | "fail", key (an i18n key under ns.check.*), vars }. */
const check = (id, status, key, vars = {}) => ({ id, status, key: `ns.check.${key}`, vars });

/**
 * The checks of one main session, from facts gathered by the caller:
 *   session  { state ("run" | "wait" | "idle"), lastAt } or null (not listed)
 *   git      { ok, branch, detached, dirty: { staged, unstaged, untracked }, conflicted, upstream: { name } | null, ahead, behind } or null (no repository)
 *   rules    { files: [{ name, hasBlock }] }
 *   handoff  { exists, mtimeMs, text, unsafe } (text: null when it could not be read)
 * -> { checks, handoff: "ok" | "missing" | "stale" }
 */
export function buildChecks({ session, git, rules, handoff, now = Date.now() }) {
  const checks = [];
  // 1. the session is idle: leaving it mid-task loses the work in flight
  if (!session) checks.push(check("idle", "fail", "idle.unknown"));
  else if (session.state === "run") checks.push(check("idle", "fail", "idle.run"));
  else if (session.state === "wait") checks.push(check("idle", "warn", "idle.wait"));
  else checks.push(check("idle", "ok", "idle.ok"));

  // 2. uncommitted changes, 3. the branch is pushed
  if (!git) {
    checks.push(check("dirty", "warn", "git.none"));
    checks.push(check("pushed", "warn", "git.none"));
  } else {
    const n = (git.dirty?.staged ?? 0) + (git.dirty?.unstaged ?? 0) + (git.dirty?.untracked ?? 0) + (git.conflicted ?? 0);
    checks.push(n ? check("dirty", "warn", n === 1 ? "dirty.one" : "dirty.n", { n }) : check("dirty", "ok", "dirty.ok"));
    if (git.detached || !git.branch) checks.push(check("pushed", "warn", "pushed.detached"));
    else if (!git.upstream) checks.push(check("pushed", "warn", "pushed.noUpstream", { branch: git.branch }));
    else if (git.ahead > 0) checks.push(check("pushed", "warn", git.behind > 0 ? "pushed.diverged" : "pushed.ahead", { n: git.ahead, m: git.behind, upstream: git.upstream.name }));
    else if (git.behind > 0) checks.push(check("pushed", "ok", "pushed.behind", { m: git.behind, upstream: git.upstream.name }));
    else checks.push(check("pushed", "ok", "pushed.ok", { upstream: git.upstream.name }));
  }

  // 4. the lanedeck rules block in CLAUDE.md / AGENTS.md (it tells the new session about .lanedeck/ and the handoff)
  const withBlock = (rules?.files ?? []).filter((f) => f.hasBlock).map((f) => f.name);
  checks.push(withBlock.length ? check("rules", "ok", "rules.ok", { files: withBlock.join(", ") }) : check("rules", "warn", "rules.missing"));

  // 5. the handoff: exists, is current, has its sections; 6. no secret in it
  let state = "ok";
  if (handoff?.unsafe) {
    state = "missing";
    checks.push(check("handoff", "fail", "handoff.unsafe"));
  } else if (!handoff?.exists) {
    state = "missing";
    checks.push(check("handoff", "fail", "handoff.missing"));
  } else {
    const age = span(now - handoff.mtimeMs);
    const last = session?.lastAt ?? null;
    if (last != null && handoff.mtimeMs < last - FRESH_MARGIN_MS) {
      state = "stale";
      checks.push(check("handoff", "fail", "handoff.stale", { age, gap: span(last - handoff.mtimeMs) }));
    } else checks.push(check("handoff", "ok", "handoff.fresh", { age }));
    if (handoff.text == null) checks.push(check("sections", "warn", "sections.unread"));
    else {
      const p = parseHandoff(handoff.text);
      if (!p.written && !p.sections.length) checks.push(check("sections", "warn", "sections.none"));
      else if (!p.written) checks.push(check("sections", "warn", "sections.noWritten", { n: p.sections.length }));
      else if (!p.sections.length) checks.push(check("sections", "warn", "sections.empty", { written: p.written }));
      else checks.push(check("sections", "ok", "sections.ok", { n: p.sections.length, written: p.written, missing: p.missing.join(", ") }));
      const hits = secretLines(handoff.text);
      checks.push(hits.length ? check("secrets", "fail", hits.length === 1 ? "secrets.one" : "secrets.n", { lines: hits.join(", ") }) : check("secrets", "ok", "secrets.ok"));
    }
  }
  return { checks, handoff: state };
}

// ---------- the launch ----------
/** The launch mode of the config (anything else is the default, Desktop). */
export const modeOf = (cfg) => (cfg?.context?.newSession === "terminal" ? "terminal" : "desktop");

/** A POSIX shell word: '...' with every ' written as '\''. */
export const shWord = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
/** An AppleScript string literal's body: backslash and double quote escaped. */
const asText = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
/** Characters cmd.exe would still read inside quotes (or that end a line): such a message is refused on the cmd path. */
const CMD_UNSAFE = /["%^&|<>!\r\n]/;

/**
 * The exact process a launch starts: { file, args, cwd, windowsHide, windowsVerbatimArguments? }. Pure: the caller passes what it
 * found on this machine.
 *   mode      "desktop": `claude --desktop` in the project folder; "terminal": a new terminal window running `claude "<message>"`.
 *             On Windows, Desktop goes through `cmd.exe /d /s /c` (see below).
 *   platform  "win32" | "darwin" | "linux" (anything else: like linux)
 *   claude    { file, pre } (server/telegram/chat.mjs resolveClaude)
 *   cwd       the project folder (from the config)
 *   hasWt     Windows Terminal (wt.exe) is on PATH
 *   args      more CLI flags: for "desktop" they replace `--desktop` (e.g. `--desktop --resume <id>`), for "terminal" they go
 *             before the message (e.g. `--session-id <id> -n <name>`, server/session/oneclick-logic.mjs)
 */
export function launchCommand({ mode, platform, claude, cwd, message = FIRST_MESSAGE, hasWt = false, comspec = "cmd.exe", args = null }) {
  if (!claude?.file) throw Object.assign(new Error("cli_missing"), { code: "cli_missing" });
  if (typeof cwd !== "string" || !cwd) throw Object.assign(new Error("no_folder"), { code: "no_folder" });
  const cli = [claude.file, ...(claude.pre ?? []), ...(mode === "terminal" && args ? args : [])];
  if (mode !== "terminal") {
    const flags = args ?? ["--desktop"];
    // macOS: the same refusal is expected without a terminal (not tried on a real Mac yet): BSD `script` gives the CLI a
    // pseudo-terminal, `script -q /dev/null <cmd...>` (no typescript file, no banner). A failure falls back to the folder,
    // `/resume` and the command to copy (server/session/oneclick.mjs).
    if (platform === "darwin") return { file: "script", args: ["-q", "/dev/null", claude.file, ...(claude.pre ?? []), ...flags], cwd, windowsHide: true };
    if (platform !== "win32") return { file: claude.file, args: [...(claude.pre ?? []), ...flags], cwd, windowsHide: true };
    // Windows: `claude --desktop` hands over to Claude Desktop only when cmd.exe starts it. Started directly (detached or not,
    // with any stdio) it exits 1, "can't run non-interactively (... or redirected output)" (#133, measured on CLI 2.1.355).
    // The line is built like Node's own shell:true (`/d /s /c "<line>"`, verbatim): /s strips only the outer quotes. The paths
    // are quoted and may hold nothing cmd reads inside quotes; the flags (and the session id) are plain words.
    const paths = [claude.file, ...(claude.pre ?? [])];
    if (paths.some((p) => CMD_UNSAFE.test(p)) || !flags.every((f) => /^[A-Za-z0-9-]+$/.test(f))) throw Object.assign(new Error("cli_path_unsafe"), { code: "cli_path_unsafe" });
    const line = [...paths.map((p) => `"${p}"`), ...flags].join(" ");
    return { file: comspec, args: ["/d", "/s", "/c", `"${line}"`], cwd, windowsHide: true, windowsVerbatimArguments: true };
  }
  if (platform === "win32") {
    // wt reads ";" as its own command separator: escaped as "\;" it reaches claude as a plain ";"
    if (hasWt) return { file: "wt.exe", args: ["-w", "new", "-d", cwd, ...cli, String(message).replace(/;/g, "\\;")], cwd, windowsHide: false };
    if (CMD_UNSAFE.test(message) || CMD_UNSAFE.test(cwd) || cli.some((c) => CMD_UNSAFE.test(c))) throw Object.assign(new Error("unsafe_for_cmd"), { code: "unsafe_for_cmd" });
    // start's first quoted argument is the window title (empty); /D sets the new window's folder
    return { file: comspec, args: ["/d", "/c", "start", "", "/D", cwd, ...cli, message], cwd, windowsHide: false };
  }
  if (platform === "darwin") {
    const line = `cd ${shWord(cwd)} && ${[...cli, message].map(shWord).join(" ")}`;
    return { file: "osascript", args: ["-e", `tell application "Terminal" to do script "${asText(line)}"`, "-e", 'tell application "Terminal" to activate'], cwd, windowsHide: false };
  }
  return { file: "x-terminal-emulator", args: ["-e", ...cli, message], cwd, windowsHide: false };
}

/** Is a launch allowed now? (at most one per LAUNCH_GAP_MS) */
export const launchAllowed = (lastAt, now = Date.now()) => lastAt == null || now - lastAt >= LAUNCH_GAP_MS;
