// The pure parts of "chat with the AI from Telegram" (#90): no network, no files, no processes. server/telegram/chat.mjs does the
// I/O; tests/telegram-chat.test.mjs drives this module.
//   * which bot commands a text is (/sessions, /stop, /help, /new and the fast ones), everything else goes to the AI as typed;
//   * whether a top-level Claude Code session is idle (waiting for a prompt) or busy (mid-turn), from its transcript's last rows;
//   * which session a message goes to (a reply to a bot message about a session, the chat's own choice, else the latest idle one);
//   * the Claude CLI's stream-json output, read line by line (a line may arrive in pieces);
//   * the answer cut into Telegram-sized, HTML-escaped messages, and the footer.
import { escapeHtml } from "./logic.mjs";

/** A Claude Code session id (a UUID): the only shape ever passed to the CLI or put in button data. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSessionId = (s) => typeof s === "string" && SESSION_ID.test(s);
/** Telegram allows 4096 characters per message; the escaped text stays under this, so entities and the footer always fit. */
export const MSG_LIMIT = 3900;
/** A session that wrote nothing for this long is not mid-turn any more (a closed window, a crash): it counts as idle. */
export const STALE_MS = 10 * 60e3;
export const DEFAULT_TIMEOUT_MIN = 15;
export const MAX_TIMEOUT_MIN = 120;

/** The chat settings of a project's telegram config: { enabled (default false), timeoutMin (1-120, default 15) }. */
export function chatSettings(tg) {
  const c = tg?.chat;
  const n = Number(c?.timeoutMin);
  return { enabled: c?.enabled === true, timeoutMin: Number.isInteger(n) && n >= 1 && n <= MAX_TIMEOUT_MIN ? n : DEFAULT_TIMEOUT_MIN };
}

// ---------- commands ----------
const COMMANDS = new Set(["sessions", "stop", "help", "start", "new", "questions", "agents", "status", "prs"]);
/** The commands lanedeck answers itself, without any AI (#95). */
export const FAST_COMMANDS = ["questions", "agents", "status", "prs"];
/** The bot's command menu (setMyCommands), in this order. */
export const MENU_COMMANDS = ["questions", "agents", "status", "prs", "sessions", "new", "stop", "help"];
/** The bot command a message is ({ cmd: "sessions" | "stop" | "help" | "new" | a fast command }), or null: anything else (other slash commands too) goes to the AI. */
export function parseCommand(text) {
  const m = typeof text === "string" ? text.trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s|$)/i) : null;
  if (!m || !COMMANDS.has(m[1].toLowerCase())) return null;
  const cmd = m[1].toLowerCase();
  return { cmd: cmd === "start" ? "help" : cmd };
}

// ---------- callback data (1-64 bytes) ----------
/** "cs:<session id>" choose a session, "cs:auto" back to automatic, "cq:<8 hex>" queue a pending message, "cx" stop. */
export function encodeChatCb(kind, arg = "") {
  if (kind === "choose" && (isSessionId(arg) || arg === "auto")) return `cs:${arg}`;
  if (kind === "queue" && /^[0-9a-f]{8}$/.test(arg)) return `cq:${arg}`;
  if (kind === "stop") return "cx";
  throw new Error("bad chat callback");
}
/** { kind, arg } of chat button data, or null for anything this module did not make. */
export function decodeChatCb(data) {
  if (data === "cx") return { kind: "stop", arg: "" };
  const m = typeof data === "string" ? data.match(/^c([sq]):(.{1,40})$/) : null;
  if (!m) return null;
  if (m[1] === "s" && (isSessionId(m[2]) || m[2] === "auto")) return { kind: "choose", arg: m[2] };
  if (m[1] === "q" && /^[0-9a-f]{8}$/.test(m[2])) return { kind: "queue", arg: m[2] };
  return null;
}

// ---------- a session from its transcript rows ----------
const textOf = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "";
/** A user row that is not a prompt: Claude Code's own notes (local commands, their output, an interrupt). The session is idle after it. */
const NOT_A_PROMPT = /^\s*(?:<command-name>|<command-message>|<local-command-|\[Request interrupted by user)/;
const turnRows = (rows) => (rows ?? []).filter((r) => r && (r.type === "user" || r.type === "assistant") && !r.isSidechain && !r.isMeta && r.message);

/**
 * "idle" (waiting for a prompt) or "busy" (mid-turn) from the last rows of a top-level transcript.
 * Busy: the last row is a prompt or a tool result the AI has not answered yet, or an assistant message with tool calls (a tool runs,
 * or waits for a permission). Idle: the AI ended its turn, the user interrupted it, or only a local command ran. A busy-looking
 * session that wrote nothing for STALE_MS is idle (the window was closed mid-turn).
 */
export function sessionState(rows, mtimeMs, now = Date.now()) {
  const turns = turnRows(rows);
  const last = turns[turns.length - 1];
  if (!last) return "idle";
  let busy;
  const content = last.message.content;
  if (last.type === "assistant") busy = Array.isArray(content) && content.some((b) => b?.type === "tool_use");
  else {
    const results = Array.isArray(content) && content.some((b) => b?.type === "tool_result");
    busy = results || !NOT_A_PROMPT.test(textOf(content));
  }
  if (busy && now - (mtimeMs || 0) > STALE_MS) return "idle";
  return busy ? "busy" : "idle";
}

const oneLine = (s, n) => { const x = String(s ?? "").replace(/\s+/g, " ").trim(); return x.length > n ? x.slice(0, n - 1).trimEnd() + "…" : x; };
/**
 * What a session is called and where it runs: { title, cwd, turns }. The title is the session's own name (/rename, or the one
 * Claude Code gave it), else its summary, else its first prompt. `head` are the first rows of the file, `tail` the last ones.
 */
export function sessionInfo(head, tail) {
  let title = "", summary = "", cwd = null, first = "";
  for (const r of [...(head ?? []), ...(tail ?? [])]) {
    if (!r || typeof r !== "object") continue;
    if (r.type === "custom-title" && typeof r.customTitle === "string" && r.customTitle.trim()) title = r.customTitle;
    else if (r.type === "ai-title" && typeof r.aiTitle === "string" && r.aiTitle.trim() && !title) title = r.aiTitle;
    else if (r.type === "summary" && typeof r.summary === "string" && r.summary.trim()) summary = r.summary;
    if (typeof r.cwd === "string" && r.cwd) cwd = r.cwd;
    if (!first && r.type === "user" && !r.isMeta && !r.isSidechain) { const t = textOf(r.message?.content); if (t.trim() && !/^\s*</.test(t) && !NOT_A_PROMPT.test(t)) first = t; }
  }
  return { title: oneLine(title || summary || first, 80), cwd, turns: turnRows(tail).length + turnRows(head).length };
}

/** Claude Code's folder name for a working directory under ~/.claude/projects (every character but A-Z a-z 0-9 becomes "-"). */
export const projectDirName = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, "-");

/**
 * The session a message goes to: { id, why } or null.
 *   1. a reply to a bot message that is about a session (an agent's "done", an earlier answer) -> that session;
 *   2. the session this chat picked with /sessions (while it still exists);
 *   3. the most recent idle session;
 *   4. else the most recent session (it is busy: the caller offers to queue).
 * `sessions` is newest first: [{ id, state }]. `auto: false` stops after 2 (with the bot agent, #95, the rest goes to it).
 */
export function pickTarget({ replyTo = null, msgMap = {}, chosen = null, sessions = [], auto = true }) {
  const has = (id) => sessions.some((s) => s.id === id);
  if (replyTo != null && isSessionId(msgMap[replyTo]) && has(msgMap[replyTo])) return { id: msgMap[replyTo], why: "reply" };
  if (isSessionId(chosen) && has(chosen)) return { id: chosen, why: "chosen" };
  if (!auto) return null;
  const idle = sessions.find((s) => s.state === "idle");
  if (idle) return { id: idle.id, why: "latest" };
  return sessions[0] ? { id: sessions[0].id, why: "busy" } : null;
}

// ---------- the CLI's stream-json output ----------
/**
 * A reader of `claude -p --output-format stream-json --verbose --include-partial-messages`: push() the stdout text as it comes
 * (a JSON line may be split over several chunks), read the answer so far with text(). Only the session's own turn counts: a
 * subagent's events (parent_tool_use_id set) are skipped. With partial messages the text comes as deltas, and the whole message
 * follows; a message already seen as deltas is not added again.
 */
export function createStreamParser() {
  let buf = "";
  let cur = null; // the message the deltas belong to
  let n = 0;
  const segs = []; const byKey = new Map();
  const streamed = new Set();
  const tools = new Set();
  const st = { sessionId: null, denied: 0, bad: 0, result: null };
  const seg = (key) => { let s = byKey.get(key); if (!s) { s = { text: "" }; segs.push(s); byKey.set(key, s); } return s; };
  function onEvent(j) {
    if (!j || typeof j !== "object" || j.parent_tool_use_id) return;
    if (j.type === "system") {
      if (j.subtype === "init" && typeof j.session_id === "string") st.sessionId = j.session_id;
      if (j.subtype === "permission_denied") st.denied++;
    } else if (j.type === "stream_event") {
      const e = j.event;
      if (e?.type === "message_start") cur = e.message?.id ?? `m${n++}`;
      else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && typeof e.delta.text === "string") {
        const id = cur ?? "?";
        streamed.add(id);
        seg(`${id}:${e.index ?? 0}`).text += e.delta.text;
      }
    } else if (j.type === "assistant" && Array.isArray(j.message?.content)) {
      const id = j.message.id;
      for (const b of j.message.content) {
        if (b?.type === "tool_use") tools.add(b.id ?? `t${n++}`);
        else if (b?.type === "text" && typeof b.text === "string" && !(id && streamed.has(id))) seg(`${id ?? "?"}:full${n++}`).text = b.text;
      }
    } else if (j.type === "result") {
      st.result = { ok: j.subtype === "success" && !j.is_error, subtype: String(j.subtype ?? ""), text: typeof j.result === "string" ? j.result : "" };
    }
  }
  function line(l) {
    const s = l.replace(/\r$/, "").trim();
    if (!s) return;
    let j;
    try { j = JSON.parse(s); } catch { st.bad++; return; }
    onEvent(j);
  }
  return {
    push(chunk) {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
      if (buf.length > 16 << 20) { buf = ""; st.bad++; } // a runaway line: drop it rather than grow forever
    },
    end() { if (buf) line(buf); buf = ""; },
    /** The answer so far: every text block of the turn, in order. After the end, the result's text when no block had any. */
    text() { const t = segs.map((s) => s.text.trim()).filter(Boolean).join("\n\n"); return t || (st.result?.text ?? "").trim(); },
    get tools() { return tools.size; },
    get denied() { return st.denied; },
    get result() { return st.result; },
    get sessionId() { return st.sessionId; },
    get bad() { return st.bad; },
  };
}

// ---------- Telegram messages ----------
/**
 * The raw text cut into pieces whose ESCAPED length is at most `limit` (so no "&amp;" is ever cut in two). Cuts at a line break,
 * else at a space, when one is in the second half of the piece; never inside a surrogate pair.
 */
export function splitText(raw, limit = MSG_LIMIT) {
  const out = [];
  let rest = String(raw ?? "");
  const cost = (ch) => (ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : 1);
  while (rest.length) {
    let used = 0, i = 0;
    while (i < rest.length && used + cost(rest[i]) <= limit) used += cost(rest[i++]);
    if (i >= rest.length) { out.push(rest); break; }
    let cut = i;
    const nl = rest.lastIndexOf("\n", i - 1), sp = rest.lastIndexOf(" ", i - 1);
    if (nl > i / 2) cut = nl + 1; else if (sp > i / 2) cut = sp + 1;
    const c = rest.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
    if (cut <= 0) cut = Math.max(1, i);
    out.push(rest.slice(0, cut).replace(/\s+$/, ""));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  return out.length ? out : [""];
}

/** "12s", "3m 05s", "1h 02m". */
export function formatDuration(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return `${m}m ${String(r).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * The messages of an answer: [html, ...]. The first starts with the session's name, the last ends with the footer (in its own
 * message when it does not fit). `text` is the raw answer; `placeholder` stands in while nothing has come yet.
 */
export function answerMessages({ title, text, footer = null, placeholder = "…" }) {
  const head = `<b>${escapeHtml(oneLine(title, 60))}</b>\n`;
  const parts = splitText(text || placeholder, MSG_LIMIT - head.length);
  const msgs = parts.map((p, i) => (i === 0 ? head : "") + escapeHtml(p));
  if (footer) {
    const f = `\n\n<i>${escapeHtml(footer)}</i>`;
    if (msgs[msgs.length - 1].length + f.length <= MSG_LIMIT) msgs[msgs.length - 1] += f;
    else msgs.push(`<i>${escapeHtml(footer)}</i>`);
  }
  return msgs;
}

/**
 * The final answer as clean messages (#104): [html, ...], no title and no streaming. The raw `text` is cut over MSG_LIMIT escaped
 * characters (Telegram allows 4096); `footer` (an error or "stopped" line, or a note) is italic at the end, in its own message when
 * it does not fit. Without any text, just the footer.
 */
export function finalMessages({ text, footer = null }) {
  const raw = String(text ?? "").trim();
  const msgs = raw ? splitText(raw, MSG_LIMIT).map(escapeHtml) : [];
  if (footer) {
    const f = `<i>${escapeHtml(footer)}</i>`;
    if (msgs.length && msgs[msgs.length - 1].length + f.length + 2 <= MSG_LIMIT) msgs[msgs.length - 1] += `

${f}`;
    else msgs.push(f);
  }
  return msgs;
}
