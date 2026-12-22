// The pure parts of the Telegram bridge (no network, no files): message text, HTML escaping, the question parser, button data,
// pairing codes. server/telegram/bot.mjs does the I/O; tests/telegram-logic.test.mjs drives this module.
import crypto from "node:crypto";
import { plainLines, suggestionOf } from "../question.mjs";
import { t } from "../i18n/index.mjs";

export const MAX_TEXT = 3500; // Telegram allows 4096 characters; stay well under it
export const PAIR_TTL_MS = 15 * 60e3;
const STAR = "★";

/** Escape text for Telegram's HTML parse mode (only & < > are special). */
export const escapeHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** One line of at most `n` characters (whitespace folded, "..." when cut). */
export const clip = (s, n) => { const x = String(s ?? "").replace(/\s+/g, " ").trim(); return x.length > n ? x.slice(0, n - 3).trimEnd() + "..." : x; };

// ---------- questions ----------
const HEAD = /^##\s+([A-Z]{1,8}\d{1,3})\b\s*(?:[—–:-]\s*)?(.*)$/;
const ANSWER = /^\s*\*\*(?:Answer|\u0627\u0644\u062c\u0648\u0627\u0628)\s*:\*\*\s*\S/i;
const OPTIONS_MARK = /^\s*\*\*Options\s*:\*\*\s*$/i;
const OPTION_LINE = /^\s*(?:[-*]\s+)?\(?([A-Za-z])[).]\s+(.*\S)\s*$/;

/** A short stable name of a question for button data: 8 hex characters of sha1(file + id). */
export const refOf = (file, id) => crypto.createHash("sha1").update(`${file}\n${id}`).digest("hex").slice(0, 8);

/** Every "## Q1 - ..." question block of the protocol files, in order: [{ file, q: { id, title, lines, answered, answer } }]. */
function questionBlocks(files) {
  const out = [];
  for (const f of files ?? []) {
    if (!f?.proto || /^00-README/i.test(f.name)) continue;
    let cur = null;
    const lines = String(f.text).replace(/\r\n?/g, "\n").split("\n");
    const plain = plainLines(lines);
    const done = () => { if (cur) out.push({ file: f.name, q: cur }); cur = null; };
    lines.forEach((l, i) => {
      const m = plain[i] && l.match(HEAD);
      if (m) { done(); cur = { id: m[1], title: m[2].trim(), lines: [], answered: false, answer: "" }; return; }
      if (plain[i] && /^#{1,2}\s/.test(l)) { done(); return; }
      if (cur) { cur.lines.push(l); if (plain[i] && ANSWER.test(l) && !cur.answered) { cur.answered = true; cur.answer = l.replace(/^\s*\*\*[^*]+:\*\*\s*/, "").trim(); } }
    });
    done();
  }
  return out;
}
/** The open ("## Q1 - ...", no **Answer:** line) questions of the protocol files: [{ file, id, title, options: [{letter,text}], suggested, ref }]. */
export const openQuestions = (files) => questionBlocks(files).filter((b) => !b.q.answered).map((b) => finish(b.file, b.q));
/** The answered questions (an **Answer:** line, waiting for the agent to pick it up): [{ file, id, title, answer, ref }]. */
export const answeredQuestions = (files) => questionBlocks(files).filter((b) => b.q.answered).map((b) => ({ file: b.file, id: b.q.id, title: b.q.title, answer: b.q.answer, ref: refOf(b.file, b.q.id) }));
function finish(file, q) {
  const plain = plainLines(q.lines);
  const options = [];
  let inOptions = false;
  q.lines.forEach((l, i) => {
    if (!plain[i]) return;
    if (OPTIONS_MARK.test(l)) { inOptions = true; return; }
    if (!inOptions) return;
    const m = l.match(OPTION_LINE);
    if (m) { if (!options.some((o) => o.letter === m[1].toUpperCase())) options.push({ letter: m[1].toUpperCase(), text: m[2].trim() }); }
    else if (l.trim()) inOptions = false;
  });
  const sg = suggestionOf(q.lines);
  return { file, id: q.id, title: q.title, options, suggested: sg && sg.option && options.some((o) => o.letter === sg.option) ? sg.option : "", ref: refOf(file, q.id) };
}

// ---------- button data (Telegram: 1-64 bytes) ----------
/** "q:<ref>:<LETTER>" (12 bytes). */
export function encodeCb(ref, letter) {
  if (!/^[0-9a-f]{8}$/.test(ref) || !/^[A-Z]$/.test(letter)) throw new Error("bad callback data");
  return `q:${ref}:${letter}`;
}
/** The { ref, letter } of a button's data, or null for anything we did not make. */
export function decodeCb(data) {
  const m = typeof data === "string" ? data.match(/^q:([0-9a-f]{8}):([A-Z])$/) : null;
  return m ? { ref: m[1], letter: m[2] } : null;
}

// ---------- messages ----------
const tx = (lang, key, vars) => t(lang, `telegram.msg.${key}`, vars);
const cut = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT - 3) + "..." : s);
/** "Open in lanedeck: <path>": a link when the public base URL is known, else the page path as text. */
function openLine(lang, path, base) {
  if (!base) return escapeHtml(tx(lang, "open", { path }));
  return `<a href="${escapeHtml(base.replace(/\/+$/, "") + path)}">${escapeHtml(tx(lang, "open", { path }))}</a>`;
}

/**
 * A message of the bridge: { text (HTML), keyboard }. kind: paired | test | question | context (a main session got big: d.name,
 * d.level, d.size, d.limit). The bot never sends "done", "PR ready" or "CI failed": those stay in lanedeck (#104).
 */
export function formatMessage(kind, d, lang, base = null) {
  const proj = escapeHtml(clip(d.project, 60));
  switch (kind) {
    case "paired": return { text: escapeHtml(tx(lang, "paired", { project: clip(d.project, 60) })), keyboard: null };
    case "test": return { text: escapeHtml(tx(lang, "test", { project: clip(d.project, 60) })), keyboard: null };
    case "question": {
      const q = d.question;
      const opts = q.options.map((o) => `${o.letter === q.suggested ? STAR + " " : ""}<b>${o.letter}</b>) ${escapeHtml(clip(o.text, 160))}`);
      const text = cut([
        `<b>${proj}</b> · ${escapeHtml(tx(lang, "question", { id: q.id }))}`,
        escapeHtml(clip(q.title, 300)),
        ...(opts.length ? ["", ...opts] : []),
        ...(q.suggested ? ["", `${STAR} ${escapeHtml(tx(lang, "suggested"))}: <b>${q.suggested}</b>`] : []),
        "", escapeHtml(tx(lang, opts.length ? "replyHint" : "replyHintFree")),
        openLine(lang, `/p/${d.pid}/questions`, base),
      ].join("\n"));
      return { text, keyboard: keyboardOf(q) };
    }
    case "context": {
      const head = d.level === "critical" ? tx(lang, "ctxCritical", { name: clip(d.name, 80), size: d.size, limit: d.limit }) : tx(lang, "ctxBig", { name: clip(d.name, 80), size: d.size });
      return { text: cut([`<b>${proj}</b> · ${escapeHtml(head)}`, escapeHtml(tx(lang, "ctxHint")), openLine(lang, "/agents", base)].join("\n")), keyboard: null };
    }
    default: throw new Error(`unknown message kind ${kind}`);
  }
}
/** Inline keyboard of a question: one button per option (the suggested one starred), 4 per row. null when there are no options. */
export function keyboardOf(q) {
  const btns = q.options.slice(0, 26).map((o) => ({ text: `${o.letter === q.suggested ? STAR + " " : ""}${o.letter}`, callback_data: encodeCb(q.ref, o.letter) }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 4) rows.push(btns.slice(i, i + 4));
  return rows.length ? { inline_keyboard: rows } : null;
}
/** The text a question message becomes once answered: the old text (plain, escaped) and "Answered: X". */
export const answeredText = (oldPlain, answer, lang) => cut(`${escapeHtml(oldPlain)}\n\n✔ ${escapeHtml(tx(lang, "answered", { answer: clip(answer, 200) }))}`);
/** A short plain reply text by key (stale, answerSaved, answerFailed). */
export const msgText = (lang, key, vars) => tx(lang, key, vars);

// ---------- pairing ----------
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789"; // 31 characters
/** A random one-time pairing code: 12 letters and digits only (valid in a t.me start link). */
export function newPairCode(rand = crypto.randomBytes) {
  return Array.from(rand(12), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
}
export const pairLink = (username, code) => `https://t.me/${username}?start=${code}`;
/** The code a "/start <code>" message carries (also "/start@bot <code>"), or null. */
export function startCode(text) {
  const m = typeof text === "string" ? text.trim().match(/^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{1,64})$/) : null;
  return m ? m[1] : null;
}
/** Whether `given` is the pending code and it has not expired (constant-time compare). */
export function pairingOk(given, code, expires, now = Date.now()) {
  if (!given || !code || !(expires > now)) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(code));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- updates ----------
/**
 * What to do with one Telegram update, given the paired chat id (or null):
 *   { kind: "pair", chatId, code } | { kind: "callback", id, chatId, messageId, data, text } | { kind: "text", chatId, text, replyTo, messageId } | { kind: "ignore" }
 * Only a PRIVATE chat can pair; once paired, anything from another chat is ignored.
 */
export function classifyUpdate(u, pairedChat) {
  const m = u?.message;
  if (m && m.chat && typeof m.text === "string") {
    const isPrivate = m.chat.type === "private";
    if (pairedChat == null) { const code = isPrivate ? startCode(m.text) : null; return code ? { kind: "pair", chatId: m.chat.id, code } : { kind: "ignore" }; }
    if (m.chat.id !== pairedChat || !isPrivate) return { kind: "ignore" };
    return { kind: "text", chatId: m.chat.id, text: m.text, replyTo: m.reply_to_message?.message_id ?? null, messageId: m.message_id ?? null };
  }
  const c = u?.callback_query;
  if (c && c.message?.chat && pairedChat != null && c.message.chat.id === pairedChat && c.message.chat.type === "private" && c.from?.id === pairedChat)
    return { kind: "callback", id: String(c.id), chatId: pairedChat, messageId: c.message.message_id, data: c.data, text: typeof c.message.text === "string" ? c.message.text : "" };
  return { kind: "ignore" };
}
