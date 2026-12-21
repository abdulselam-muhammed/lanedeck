// "Chat with the AI from Telegram" (#90, #95): a free-text message from the paired chat goes to the project's lanedeck assistant
// (the bot agent, server/telegram/botagent.mjs: its own session with only the lanedeck tools), or straight to a Claude Code session
// of the project, and the answer comes back to the chat as ONE clean message when it is ready (#104: no placeholder, no streamed
// edits, no Stop button; a 👀 reaction and "typing…" while it works, then 👍 or 😢, see server/telegram/ack.mjs).
//   * where it goes: a reply to a bot message about a session -> that one; else the one picked with /sessions; else the bot
//     agent (without one: the project's most recent top-level session that is idle). A busy target gets a "Queue it" button;
//   * the assistant hands work to a session with its send_to_session tool: that session run is the assistant run's child (same
//     one-run slot, /stop and the timeout end both), its final answer goes back to the assistant, which relays it;
//   * the run: `claude -p --resume <session> --output-format stream-json --verbose --include-partial-messages
//     --permission-prompts none`, the message on stdin, cwd = the session's own folder, an argument array (never a shell). A
//     resumed print run keeps the session id and appends the turn to the SAME transcript (no --fork-session). It uses the user's
//     own permission settings; whatever would ask for a permission is refused (nobody can answer a prompt from Telegram);
//   * one run per project at a time (so never two in one session), a timeout, /stop kills only the process tree started here;
//   * every run is logged (time, session, ok/error) in telegram-state.json next to the config file.
// Off by default: projects[].telegram.chat = { enabled, timeoutMin }. Pure parts: server/telegram/chat-logic.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { isWin, killTree, safeSpawn } from "../platform.mjs";
import { t } from "../i18n/index.mjs";
import { TgError } from "./api.mjs";
import { clip, escapeHtml } from "./logic.mjs";
import { chatSettings, createStreamParser, decodeChatCb, encodeChatCb, finalMessages, formatDuration, isSessionId, parseCommand, pickTarget, projectDirName, sessionInfo, sessionState } from "./chat-logic.mjs";
import { REACT, startAck, TYPING_MS } from "./ack.mjs";

const KEEP_MSGS = 300; // bot message -> session, for replies
const KEEP_LOG = 30;
const QUEUE_MAX = 5;
const QUEUE_TTL_MS = 2 * 3600e3;
const PENDING_TTL_MS = 30 * 60e3;
const HEAD_BYTES = 64 << 10;
const TAIL_BYTES = 256 << 10;

// ---------- the Claude CLI ----------
function whichClaude() {
  try {
    const out = execFileSync(isWin() ? "where" : "which", ["claude"], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && fs.existsSync(s));
  } catch { return []; }
}
/**
 * How to start the Claude Code CLI: { file, pre } (pre = arguments before ours), or null when it cannot be started without a
 * shell. `configured` is tools.claude from the config: a binary, or a .js/.mjs file run with this Node. Otherwise found on PATH;
 * on Windows the npm shim (claude.cmd) cannot run without a shell, so the claude.exe it points to is used.
 */
export function resolveClaude(configured, { win = isWin(), found = whichClaude, exists = fs.existsSync, home = os.homedir() } = {}) {
  const asCmd = (p) => (/\.[cm]?js$/i.test(p) ? { file: process.execPath, pre: [p] } : /\.(cmd|bat|ps1)$/i.test(p) ? null : { file: p, pre: [] });
  if (configured) return asCmd(configured);
  const list = found();
  if (!win) return { file: list[0] || "claude", pre: [] };
  const exe = list.find((p) => /\.exe$/i.test(p));
  if (exe) return { file: exe, pre: [] };
  for (const p of list) {
    const pkg = path.join(path.dirname(p), "node_modules", "@anthropic-ai", "claude-code");
    for (const c of [path.join(pkg, "bin", "claude.exe"), path.join(pkg, "cli.js")]) if (exists(c)) return asCmd(c);
  }
  const local = path.join(home, ".local", "bin", "claude.exe");
  return exists(local) ? { file: local, pre: [] } : null;
}
/** The CLI arguments of one run. `prompts`: false for an older CLI that does not know --permission-prompts. */
export const runArgs = (sid, prompts = true) => ["-p", "--resume", sid, "--output-format", "stream-json", "--verbose", "--include-partial-messages", ...(prompts ? ["--permission-prompts", "none"] : [])];

// ---------- the sessions of a project (top-level transcripts in its Claude Code folder) ----------
/** JSON rows of a byte range of a file; a line cut by the range is dropped. */
function readRows(file, start, len, size) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.max(0, Math.min(len, size - start)));
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    if (start + buf.length < size) text = text.slice(0, text.lastIndexOf("\n") + 1);
    const rows = [];
    for (const l of text.split("\n")) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch { /* a broken line */ } }
    return rows;
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}
/** The newest top-level sessions of a Claude Code project folder: [{ id, title, cwd, state, lastAt }], newest first. */
export function listSessions(dir, now = Date.now(), limit = 20) {
  if (!dir) return [];
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const e of ents) {
    const id = e.name.replace(/\.jsonl$/, "");
    if (!e.isFile() || !e.name.endsWith(".jsonl") || !isSessionId(id)) continue;
    try { const st = fs.statSync(path.join(dir, e.name)); files.push({ id, file: path.join(dir, e.name), mtime: st.mtimeMs, size: st.size }); } catch { /* gone */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const f of files.slice(0, limit)) {
    const head = readRows(f.file, 0, HEAD_BYTES, f.size);
    const tail = f.size > HEAD_BYTES ? readRows(f.file, Math.max(0, f.size - TAIL_BYTES), TAIL_BYTES, f.size) : head;
    const info = sessionInfo(head, f.size > HEAD_BYTES ? tail : []);
    if (!info.turns) continue; // nothing was said in it yet
    out.push({ id: f.id, title: info.title || f.id.slice(0, 8), cwd: info.cwd, state: sessionState(tail, f.mtime, now), lastAt: f.mtime });
  }
  return out;
}

/**
 * @param {object} o
 * @param {() => object} o.getConfig
 * @param {(pid: string) => object} o.ps          the project's state in telegram-state.json (bot.mjs); `chat` lives in it
 * @param {() => void} o.save
 * @param {() => { file: string, pre: string[] } | null} [o.claude]   how to start the CLI (tests: a fake CLI)
 * @param {ReturnType<typeof import("./botagent.mjs").createBotAgent> | null} [o.agent]   the project's bot agent (#95); without it
 *   a free message goes to the latest idle session as in #90
 */
export function createChat({ getConfig, ps, save, now = Date.now, log = () => {}, claude = null, sessionsOf = null, typingMs = TYPING_MS, queueTickMs = 5000, timeoutMs = null, agent = null }) {
  const projectOf = (pid) => getConfig().projects.find((p) => p.id === pid);
  const lang = () => getConfig().ui.lang;
  const tx = (key, vars) => t(lang(), `telegram.msg.${key}`, vars);
  const cs = (pid) => chatSettings(projectOf(pid)?.telegram);
  const runTimeout = (pid) => timeoutMs ?? cs(pid).timeoutMin * 60e3;
  const state = (pid) => { const s = ps(pid); s.chat ??= {}; s.chat.msgs ??= {}; s.chat.log ??= []; s.chat.chosen ??= null; return s.chat; };
  let cli = null;
  const claudeCmd = claude ?? (() => { if (!cli || now() - cli.at > 60e3) cli = { at: now(), cmd: resolveClaude(getConfig().tools?.claude ?? null) }; return cli.cmd; });
  const listFor = (pid) => (sessionsOf ? sessionsOf(pid) : listSessions(projectOf(pid)?.claudeProjectDir, now()));

  const runs = new Map(); // pid -> the run in progress (a session run, or the bot agent's run with at most one nested session run)
  const busySessions = new Set();
  const queues = new Map(); // pid -> [{ kind: "work" | "agent", sid, text, chatId, replyTo, at, api }]; replyTo = the user's message the answer replies to
  const pending = new Map(); // token -> { pid, kind, sid, text, chatId, replyTo, at }: a busy answer's "Queue it" button
  let tick = null;

  /** Remember that a bot message is about a session (a reply to it targets that session). */
  function remember(pid, messageId, sid) {
    if (messageId == null || !isSessionId(sid)) return;
    const m = state(pid).msgs;
    m[messageId] = sid;
    const ids = Object.keys(m);
    for (const k of ids.slice(0, Math.max(0, ids.length - KEEP_MSGS))) delete m[k];
    save();
  }
  const say = (api, chatId, html, kb, replyTo = null) => api.sendMessage(chatId, html, kb, replyTo).catch(() => null);
  const titleOf = (s) => clip(s?.title || s?.id?.slice(0, 8) || "?", 60);
  const agentTitle = (pid) => clip(tx("agentTitle", { project: clip(projectOf(pid)?.name ?? pid, 40) }), 60);

  /** The folder a session runs in: its own cwd (or the project's repo) when Claude Code's folder name for it is this project's folder. */
  function folderOf(pid, sess) {
    const p = projectOf(pid);
    const want = path.basename(String(p?.claudeProjectDir ?? "")).toLowerCase();
    for (const c of [sess.cwd, p?.repoPath]) {
      if (typeof c !== "string" || !path.isAbsolute(c)) continue;
      if (projectDirName(path.resolve(c)).toLowerCase() !== want) continue;
      try { if (fs.statSync(c).isDirectory()) return c; } catch { /* missing */ }
    }
    return null;
  }

  function logRun(pid, entry) {
    const l = state(pid).log;
    l.push(entry);
    if (l.length > KEEP_LOG) l.splice(0, l.length - KEEP_LOG);
    save();
  }

  // ---------- one run ----------
  /** The final answer: one message (more only past the Telegram limit), the first a reply to the user's message. */
  async function deliver(run, text, footer) {
    const msgs = finalMessages({ text, footer });
    for (let i = 0; i < msgs.length; i++) {
      let m = null;
      for (let attempt = 0; attempt < 2 && !m; attempt++) {
        try { m = await run.api.sendMessage(run.chatId, msgs[i], null, i === 0 ? run.replyTo : null); }
        catch (e) { if (attempt === 0) await new Promise((r) => { const t = setTimeout(r, e instanceof TgError && e.retryAfter ? Math.min(e.retryAfter, 10) * 1000 : 500); t.unref?.(); }); }
      }
      if (!m) break;
      if (run.kind === "work") remember(run.pid, m.message_id, run.sid); // a reply to the answer goes back to that session
    }
  }

  /** The CLI arguments of a run: the bot agent's own (botagent.mjs), or a session's resume. */
  const argsOf = (run, prompts) => (run.prep ? run.prep.argsOf(prompts) : runArgs(run.sid, prompts));
  function spawnRun(run, prompts = true) {
    const child = safeSpawn(run.cmd.file, [...run.cmd.pre, ...argsOf(run, prompts)], { cwd: run.cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: run.prep?.env ?? process.env },
      (e) => { run.reason ??= e?.code === "ENOENT" ? "cli_missing" : "spawn"; setImmediate(() => void finish(run, -1)); });
    run.child = child;
    run.prompts = prompts;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d) => { run.parser.push(d); });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d) => { run.err = (run.err + d).slice(-4000); });
    child.stdin?.on("error", () => { /* the CLI ended before reading it */ });
    child.stdin?.end(run.text);
    child.on("close", (code) => void finish(run, code));
  }
  const newRun = (o) => ({ startedAt: now(), parser: createStreamParser(), err: "", reason: null, done: false, ...o });
  function arm(run, ms) {
    run.deadline = now() + ms;
    run.timer = setTimeout(() => { run.reason ??= "timeout"; if (run.child) killTree(run.child); if (run.nested && !run.nested.done) stopRun(run.nested, "timeout"); }, ms);
    run.timer.unref?.();
  }
  /** End a run from outside (/stop, a timeout of its parent): its own process tree only. */
  function stopRun(run, reason = "stopped") {
    run.reason ??= reason;
    if (run.nested && !run.nested.done) stopRun(run.nested, reason);
    if (run.child) killTree(run.child); else if (!run.silent) void finish(run, -1);
  }

  async function startRun(pid, api, chatId, sess, text, replyTo = null) {
    const sid = sess.id;
    const title = titleOf(sess);
    const cmd = claudeCmd();
    const cwd = folderOf(pid, sess);
    const ack = startAck(api, chatId, replyTo, { typingMs });
    if (!cmd || !cwd) {
      const reason = !cmd ? "cli_missing" : "no_folder";
      await say(api, chatId, escapeHtml(tx(reason === "cli_missing" ? "chatCliMissing" : "chatNoFolder", { name: title })), null, replyTo);
      logRun(pid, { at: now(), sid, title, ok: false, error: reason, ms: 0, tools: 0 });
      ack.stop(); void ack.react(REACT.fail);
      return;
    }
    const run = newRun({ kind: "work", pid, sid, title, api, chatId, replyTo, ack, text, cmd, cwd });
    runs.set(pid, run); busySessions.add(sid);
    arm(run, runTimeout(pid));
    spawnRun(run);
  }

  /** A message for the project's bot agent (#95): its own session, in its empty folder, with only the lanedeck tools. */
  async function startAgentRun(pid, api, chatId, text, replyTo = null) {
    const title = agentTitle(pid);
    const cmd = claudeCmd();
    const ack = startAck(api, chatId, replyTo, { typingMs });
    const failEarly = async (key, error) => {
      await say(api, chatId, escapeHtml(tx(key, { name: title })), null, replyTo);
      logRun(pid, { at: now(), sid: null, title, ok: false, error, ms: 0, tools: 0, agent: true });
      ack.stop(); void ack.react(REACT.fail);
    };
    if (!cmd) return failEarly("chatCliMissing", "cli_missing");
    const run = newRun({ kind: "agent", id: crypto.randomBytes(8).toString("hex"), pid, title, api, chatId, replyTo, ack, text, cmd });
    if (!prepareAgent(run)) return failEarly("chatAgentFailed", "prepare");
    runs.set(pid, run);
    arm(run, runTimeout(pid));
    spawnRun(run);
  }
  /** The bot agent's folder, session, token and MCP config file for one spawn. False when they cannot be made. */
  function prepareAgent(run) {
    try {
      run.prep?.cleanup();
      run.prep = agent.prepare(run.pid, { runId: run.id, timeoutMs: runTimeout(run.pid), project: projectOf(run.pid)?.name ?? run.pid, lang: lang() });
      run.sid = run.prep.sid; run.cwd = run.prep.cwd;
      return true;
    } catch (e) { log("telegram: the bot agent could not start:", e?.code || "error"); run.prep = null; return false; }
  }

  async function finish(run, code) {
    if (run.done || run.finishing) return;
    // An older CLI without --permission-prompts: once more without it (its print mode never asks either).
    if (run.prompts && !run.parser.sessionId && !run.reason && code !== 0 && /unknown option.*permission-prompts/i.test(run.err)) { run.err = ""; spawnRun(run, false); return; }
    // The bot agent's stored session is gone (deleted by hand, another machine): start a new one, once, with the same message.
    if (run.kind === "agent" && !run.retried && !run.reason && !run.prep?.isNew && !run.parser.sessionId && /no conversation found/i.test(run.err)) {
      run.retried = true; run.err = ""; run.parser = createStreamParser();
      agent.reset(run.pid);
      if (prepareAgent(run)) { spawnRun(run, run.prompts); return; }
    }
    run.finishing = true;
    clearTimeout(run.timer);
    run.parser.end();
    if (run.nested && !run.nested.done) stopRun(run.nested, "stopped");
    run.done = true;
    const ms = now() - run.startedAt;
    const r = run.parser.result;
    const noSession = /no conversation found/i.test(run.err);
    const reason = run.reason ?? (noSession ? "no_session" : r ? (r.ok ? null : r.subtype || "error") : code === 0 ? "no_result" : `exit_${code}`);
    if (run.kind === "agent") {
      if (run.parser.sessionId === run.sid) agent.remember(run.pid, run.sid); // the CLI opened it: the next message resumes it
      run.prep?.cleanup();
    }
    if (run.silent) { // a session run started by the bot agent (send_to_session): its answer goes back to the agent, not to the chat
      busySessions.delete(run.sid);
      logRun(run.pid, { at: run.startedAt, sid: run.sid, title: run.title, ok: !reason, error: reason, ms, tools: run.parser.tools, via: "agent" });
      run.onDone?.({ status: !reason ? "done" : reason === "timeout" ? "timeout" : "failed", reason, text: run.parser.text(), title: run.title });
      return;
    }
    const vars = { tools: run.parser.tools, time: formatDuration(ms), min: cs(run.pid).timeoutMin, reason };
    // Success: just the answer. Anything else adds one short line saying why (a stopped run is not a failure: no 😢).
    let footer = !reason ? null
      : reason === "stopped" ? tx("chatStopped", vars)
        : reason === "timeout" ? tx("chatTimeout", vars)
          : reason === "cli_missing" ? tx("chatCliMissing", { name: run.title })
            : reason === "no_session" ? tx("chatNoSession", vars)
              : tx("chatFailed", vars);
    if (run.parser.denied) footer = [footer, tx("chatDenied", { n: run.parser.denied })].filter(Boolean).join(" · ");
    const answer = run.parser.text() || (!reason ? tx("chatNoText") : "");
    run.ack?.stop();
    await deliver(run, answer, footer);
    void run.ack?.react(!reason ? REACT.ok : reason === "stopped" ? null : REACT.fail);
    runs.delete(run.pid); busySessions.delete(run.sid);
    logRun(run.pid, { at: run.startedAt, sid: run.sid, title: run.title, ok: !reason, error: reason, ms, tools: run.parser.tools, ...(run.kind === "agent" ? { agent: true } : {}) });
    void drain(run.pid);
  }

  // ---------- send_to_session: the bot agent hands a message to a work session (#95) ----------
  /**
   * Called by the lanedeck MCP tool for the run that owns `ctx.runId`. Resolves { status: "done" | "queued" | "timeout" |
   * "failed" | "busy" | "no_session", text, title }. The session run is the agent run's child: it shares the project's one-run
   * slot (no second run of the project can start meanwhile), /stop and the agent's timeout end it too, and it gets at most the
   * time the agent run has left.
   */
  async function sendToSession(ctx, sidArg, message) {
    const pid = ctx?.pid;
    const parent = runs.get(pid);
    if (!parent || parent.kind !== "agent" || parent.id !== ctx.runId || parent.done || parent.finishing) return { status: "failed", text: "this assistant run has ended" };
    if (parent.nested && !parent.nested.done) return { status: "busy", text: "a session is still answering the previous message; wait for it" };
    const sessions = listFor(pid);
    const pick = sidArg ? (sessions.some((s) => s.id === sidArg) ? { id: sidArg } : null) : pickTarget({ sessions });
    const sess = pick && sessions.find((s) => s.id === pick.id);
    if (!sess) return { status: "no_session", text: sidArg ? "no such session in this project's recent sessions" : "this project has no Claude Code session; the owner has to start one in Claude Code first" };
    const title = titleOf(sess);
    if (busySessions.has(sess.id) || sess.state === "busy") {
      const q = queues.get(pid) ?? [];
      if (q.length >= QUEUE_MAX) return { status: "busy", text: "the session is busy and the queue is full", title };
      q.push({ kind: "work", sid: sess.id, text: message, chatId: parent.chatId, replyTo: parent.replyTo, at: now(), api: parent.api }); // it runs later: its answer replies to the message that started this
      queues.set(pid, q); armTick();
      return { status: "queued", text: "", title };
    }
    const cmd = claudeCmd();
    const cwd = folderOf(pid, sess);
    if (!cmd || !cwd) return { status: "failed", text: !cmd ? "Claude Code was not found on this computer" : "this session's folder was not found", title };
    const left = (parent.deadline ?? now()) - now() - 15e3;
    if (left < 20e3) return { status: "timeout", text: "", title };
    const m = await say(parent.api, parent.chatId, escapeHtml(tx("chatPassed", { name: title })), null, parent.replyTo); // a reply to this goes straight to that session
    if (m) remember(pid, m.message_id, sess.id);
    if (parent.done || parent.finishing) return { status: "failed", text: "this assistant run has ended", title };
    const run = newRun({ kind: "work", silent: true, pid, sid: sess.id, title, api: parent.api, chatId: parent.chatId, text: message, cmd, cwd });
    parent.nested = run; busySessions.add(sess.id);
    return new Promise((resolve) => {
      run.onDone = resolve;
      run.timer = setTimeout(() => { run.reason ??= "timeout"; if (run.child) killTree(run.child); }, Math.min(left, runTimeout(pid)));
      run.timer.unref?.();
      spawnRun(run);
    });
  }

  // ---------- busy sessions and the queue ----------
  /** Why a session cannot take a message now: "run" (this project already runs one), "session" (it is mid-turn), or null. */
  const busyReason = (pid, sess) => (runs.has(pid) || busySessions.has(sess.id) ? "run" : sess.state === "busy" ? "session" : null);

  /** Offer the "Queue it" button for a message that cannot run now. */
  async function offerQueue(pid, api, chatId, item, html) { // item: { kind, sid, text, replyTo }
    for (const [k, v] of pending) if (now() - v.at > PENDING_TTL_MS) pending.delete(k);
    const tok = crypto.randomBytes(4).toString("hex");
    pending.set(tok, { pid, ...item, chatId, at: now() });
    if (pending.size > 20) pending.delete(pending.keys().next().value);
    const m = await say(api, chatId, html, { inline_keyboard: [[{ text: tx("chatQueueBtn"), callback_data: encodeChatCb("queue", tok) }]] }, item.replyTo);
    if (m && item.sid) remember(pid, m.message_id, item.sid);
  }
  async function submit(pid, api, chatId, sess, text, replyTo = null) {
    const why = busyReason(pid, sess);
    if (!why) return startRun(pid, api, chatId, sess, text, replyTo);
    await offerQueue(pid, api, chatId, { kind: "work", sid: sess.id, text, replyTo }, escapeHtml(tx(why === "run" ? "chatRunBusy" : "chatBusy", { name: titleOf(sess) })));
  }
  async function submitAgent(pid, api, chatId, text, replyTo = null) {
    if (!runs.has(pid)) return startAgentRun(pid, api, chatId, text, replyTo);
    await offerQueue(pid, api, chatId, { kind: "agent", sid: null, text, replyTo }, escapeHtml(tx("chatRunBusy", { name: agentTitle(pid) })));
  }

  function armTick() {
    const any = [...queues.values()].some((q) => q.length);
    if (any && !tick) { tick = setInterval(() => { for (const pid of queues.keys()) void drain(pid); }, queueTickMs); tick.unref?.(); }
    if (!any && tick) { clearInterval(tick); tick = null; }
  }
  /** Start the first queued message of a project when nothing runs there (and, for a session, when it is idle). */
  async function drain(pid) {
    const q = queues.get(pid);
    if (!q?.length || runs.has(pid)) return armTick();
    const api = q[0].api;
    if (now() - q[0].at > QUEUE_TTL_MS) { const it = q.shift(); await say(api, it.chatId, escapeHtml(tx("chatQueueExpired")), null, it.replyTo); armTick(); return drain(pid); }
    if (q[0].kind === "agent") {
      const it = q.shift();
      armTick();
      if (!agent || !cs(pid).enabled) return drain(pid);
      return startAgentRun(pid, api, it.chatId, it.text, it.replyTo);
    }
    const sess = listFor(pid).find((s) => s.id === q[0].sid);
    if (!sess) { const it = q.shift(); await say(api, it.chatId, escapeHtml(tx("chatNoSessionNow")), null, it.replyTo); armTick(); return drain(pid); }
    if (busyReason(pid, sess)) return armTick();
    const it = q.shift();
    armTick();
    await startRun(pid, api, it.chatId, sess, it.text, it.replyTo);
  }

  // ---------- commands ----------
  function ago(ms) {
    const m = Math.max(0, Math.round((now() - ms) / 60e3));
    return m < 1 ? tx("agoNow") : m < 60 ? tx("agoMin", { n: m }) : m < 48 * 60 ? tx("agoH", { n: Math.round(m / 60) }) : tx("agoD", { n: Math.round(m / 1440) });
  }
  async function sessionsCmd(pid, api, chatId) {
    const list = listFor(pid).slice(0, 5);
    if (!list.length) return void (await say(api, chatId, escapeHtml(tx("chatSessionsNone"))));
    const chosen = state(pid).chosen;
    const lines = list.map((s, i) => `${i + 1}. ${escapeHtml(titleOf(s))} · ${escapeHtml(tx(s.state === "busy" ? "chatStateBusy" : "chatStateIdle"))} · ${escapeHtml(ago(s.lastAt))}${s.id === chosen ? " ★" : ""}`);
    const mode = list.some((s) => s.id === chosen) ? tx("chatModeChosen") : tx(agent ? "chatModeAgent" : "chatModeAuto");
    const html = `<b>${escapeHtml(tx("chatSessionsTitle", { project: clip(projectOf(pid)?.name ?? pid, 60) }))}</b>\n${lines.join("\n")}\n\n${escapeHtml(mode)}`;
    const rows = list.map((s, i) => [{ text: `${i + 1}. ${clip(titleOf(s), 30)}`, callback_data: encodeChatCb("choose", s.id) }]);
    rows.push([{ text: tx(agent ? "chatAgentBtn" : "chatAutoBtn"), callback_data: encodeChatCb("choose", "auto") }]);
    await say(api, chatId, html, { inline_keyboard: rows });
  }
  async function stopCmd(pid, api, chatId) {
    const q = queues.get(pid) ?? [];
    const dropped = q.length;
    queues.set(pid, []); armTick();
    const run = runs.get(pid);
    if (run) stopRun(run, "stopped");
    const text = run ? tx("chatStopping") : tx("chatNothing");
    await say(api, chatId, escapeHtml(dropped ? `${text} ${tx("chatDropped", { n: dropped })}` : text));
  }
  async function newCmd(pid, api, chatId) {
    if (!agent) return void (await say(api, chatId, escapeHtml(tx("chatOff"))));
    agent.reset(pid);
    state(pid).chosen = null; save(); // free messages go to the assistant again
    await say(api, chatId, escapeHtml(tx("chatNewDone")));
  }
  const helpText = (pid) => [tx(agent ? "chatHelpAgent" : "chatHelp"), tx("chatLimit"), ...(cs(pid).enabled ? [] : [tx("chatOff")])].map(escapeHtml).join("\n\n");

  /** A text from the paired chat that is not an answer to a question (the fast commands are answered by bot.mjs). */
  async function onText(pid, api, c) {
    const cmd = parseCommand(c.text);
    if (cmd?.cmd === "stop") return stopCmd(pid, api, c.chatId);
    if (cmd?.cmd === "help") return void (await say(api, c.chatId, helpText(pid)));
    if (!cs(pid).enabled) return void (await say(api, c.chatId, escapeHtml(tx("chatOff"))));
    if (cmd?.cmd === "sessions") return sessionsCmd(pid, api, c.chatId);
    if (cmd?.cmd === "new") return newCmd(pid, api, c.chatId);
    const text = String(c.text ?? "").trim();
    if (!text) return;
    const sessions = listFor(pid);
    // A reply to a message about a session, or a session picked with /sessions: that session directly. Anything else goes to the
    // project's bot agent (#95), or, without one, to the latest idle session (#90).
    const target = pickTarget({ replyTo: c.replyTo, msgMap: state(pid).msgs, chosen: state(pid).chosen, sessions, auto: !agent });
    if (target) return submit(pid, api, c.chatId, sessions.find((s) => s.id === target.id), text, c.messageId ?? null);
    if (agent) return submitAgent(pid, api, c.chatId, text, c.messageId ?? null);
    return void (await say(api, c.chatId, escapeHtml(tx("chatNoTarget")), null, c.messageId ?? null));
  }

  /** A button of this module ("c..." data). */
  async function onCallback(pid, api, c) {
    const cb = decodeChatCb(c.data);
    const ack = (text) => api.answerCallback(c.id, text).catch(() => {});
    if (!cb) return ack(tx("stale"));
    if (cb.kind === "stop") { await ack(); return stopCmd(pid, api, c.chatId); } // the Stop button of an older message (#104 no longer sends one)
    if (!cs(pid).enabled) return ack(tx("chatOff"));
    if (cb.kind === "choose") {
      const auto = tx(agent ? "chatModeAgent" : "chatModeAuto");
      if (cb.arg === "auto") { state(pid).chosen = null; save(); await ack(auto); return void (await say(api, c.chatId, escapeHtml(auto))); }
      const sess = listFor(pid).find((s) => s.id === cb.arg);
      if (!sess) return ack(tx("chatNoSessionNow"));
      state(pid).chosen = sess.id; save();
      await ack(tx("chatChosen", { name: titleOf(sess) }));
      const m = await say(api, c.chatId, escapeHtml(tx("chatChosen", { name: titleOf(sess) })));
      if (m) remember(pid, m.message_id, sess.id);
      return;
    }
    // queue
    const p = pending.get(cb.arg);
    if (!p || p.pid !== pid) return ack(tx("chatQueueGone"));
    const q = queues.get(pid) ?? [];
    if (q.length >= QUEUE_MAX) return ack(tx("chatQueueFull"));
    pending.delete(cb.arg);
    q.push({ kind: p.kind ?? "work", sid: p.sid, text: p.text, chatId: p.chatId, replyTo: p.replyTo ?? null, at: now(), api });
    queues.set(pid, q);
    await ack(tx("chatQueued", { n: q.length }));
    await api.editMessage(c.chatId, c.messageId, escapeHtml(tx("chatQueued", { n: q.length }))).catch(() => {});
    armTick();
    await drain(pid);
  }

  /** For the Telegram page: the settings, what runs now, the queue and the latest runs (never the messages themselves). */
  function status(pid) {
    const run = runs.get(pid);
    const s = ps(pid).chat;
    return {
      ...cs(pid),
      running: run ? { title: run.nested && !run.nested.done ? `${run.title} → ${run.nested.title}` : run.title, since: run.startedAt } : null,
      queued: queues.get(pid)?.length ?? 0,
      agent: agent ? { session: !!agent.session(pid) } : null,
      log: (s?.log ?? []).slice(-5).reverse().map((e) => ({ at: e.at, title: e.title, ok: !!e.ok, error: e.error ?? null, ms: e.ms ?? 0, tools: e.tools ?? 0 })),
    };
  }
  /** The page's "Reset assistant" (= /new). True when there was a session to forget. */
  const resetAgent = (pid) => (agent ? agent.reset(pid) : false);
  /** Stop a project's run and queue (disconnect), or every one (server stop). */
  function stop(pid = null) {
    for (const [id, run] of runs) if (pid == null || id === pid) stopRun(run, "stopped");
    for (const id of [...queues.keys()]) if (pid == null || id === pid) queues.delete(id);
    armTick();
  }

  return { onText, onCallback, remember, status, stop, resetAgent, sendToSession, running: (pid) => runs.has(pid), drain, hasAgent: () => !!agent };
}
