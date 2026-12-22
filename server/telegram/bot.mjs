// The Telegram bridge of lanedeck: ONE bot per project (the bot token is that project's own, in the local user config), ONE
// long-polling loop per connected project. Nothing here talks to any host but api.telegram.org (server/telegram/api.mjs).
//   * pairing: the first private chat that sends "/start <one-time code>" is bound to the project; every other chat is ignored;
//   * the bot is quiet (#104): it never announces "agent done", "PR ready" or "CI failed" (those stay in lanedeck). It sends answers to
//     what the owner asks, follow-ups about it (server/telegram/chat.mjs), a QUESTION that waits for him, and a main session that
//     got big (once per level, while it is idle: server/context.mjs) so a handoff is written before auto-compaction;
//   * a question goes out with its options as buttons; a button (or a reply to the message) writes the answer into the inbox
//     file through server/telegram/answer.mjs, exactly the "**Answer:**" line a human would type;
//   * /questions, /agents, /status, /prs are answered by lanedeck itself, from the same data the lanedeck MCP tools read
//     (server/mcp/tools.mjs, server/telegram/fastpath.mjs): no AI involved;
//   * any other text (when the project allows it) goes to the project's lanedeck assistant or a session: server/telegram/chat.mjs.
// State that is not a setting (bound chat id, update offset, pairing code, what was already announced) is kept next to the config
// file in telegram-state.json, never in the project's .lanedeck/ folder and never in git. Pure parts: server/telegram/logic.mjs.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createApi, TgError } from "./api.mjs";
import { writeAnswer } from "./answer.mjs";
import { createChat } from "./chat.mjs";
import { createBotAgent } from "./botagent.mjs";
import { FAST_COMMANDS, MENU_COMMANDS, parseCommand } from "./chat-logic.mjs";
import { agentsText, menuOf, prsText, questionsHead, QUESTIONS_SHOWN, statusText } from "./fastpath.mjs";
import { createProjectTools } from "../mcp/tools.mjs";
import { REACT, startAck, TYPING_MS } from "./ack.mjs";
import { shortTokens } from "../context-logic.mjs";
import { answeredText, classifyUpdate, decodeCb, formatMessage, msgText, newPairCode, openQuestions, pairLink, pairingOk, PAIR_TTL_MS } from "./logic.mjs";

const KEEP_Q = 100; // question messages remembered (for free-text replies)

const hash = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 8);
const emptyState = () => ({ known: { q: [] }, baselined: { snap: false }, qmsgs: {}, offset: 0 });

/** The abortable sleep of the poll loop's backoff. */
const defaultSleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms); t.unref?.();
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

/**
 * @param {object} o
 * @param {string} o.stateFile                       where the bridge keeps its non-setting state
 * @param {() => object} o.getConfig                 the live config (projects[].telegram = { token, chat }, ui.lang)
 * @param {(pid: string) => { dir: string|null, files: object[] } | null} o.inboxOf   the project's inbox folder and its files
 * @param {typeof fetch} [o.fetchImpl]               the HTTP client (tests pass a fake)
 * @param {() => string|null} [o.baseUrl]            the public base URL of the dashboard when it is known (links), else null
 * @param {object} [o.chat]                          options of the AI chat (server/telegram/chat.mjs; tests pass a fake CLI)
 * @param {object} [o.tools]                         the project data functions (server/mcp/tools.mjs); by default made from inboxOf
 * @param {{ tokens: object, mcpUrl: string|(() => string), configDir?: string }} [o.agent]   the bot agent (#95): the MCP run tokens
 *   and where the MCP server calls lanedeck. Without it, a free message goes to the latest idle session (#90).
 */
export function createTelegram({ stateFile, getConfig, inboxOf, fetchImpl = globalThis.fetch, baseUrl = () => null, now = Date.now, sleep = defaultSleep, log = (...a) => console.error(...a), chat: chatOpts = {}, tools = null, agent: agentOpts = null }) {
  let st = null;
  const loops = new Map(); // project id -> { token, abort, stopped, done }
  const projectOf = (pid) => getConfig().projects.find((p) => p.id === pid);
  const tokenOf = (pid) => projectOf(pid)?.telegram?.token || null;
  const lang = () => getConfig().ui.lang;

  function load() {
    if (st) return st;
    st = { v: 1, projects: {} };
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (j && typeof j === "object" && j.projects && typeof j.projects === "object") st.projects = j.projects;
    } catch { /* first run, or an unreadable file: start clean */ }
    return st;
  }
  let saveT = null;
  function saveNow() {
    clearTimeout(saveT); saveT = null;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(load(), null, 2) + "\n", "utf8");
      fs.renameSync(tmp, stateFile);
    } catch (e) { log("telegram: could not save its state:", e.code || "error"); }
  }
  const save = () => { if (!saveT) { saveT = setTimeout(saveNow, 300); saveT.unref?.(); } };
  const ps = (pid) => { const s = load(); return (s.projects[pid] ??= emptyState()); };
  const agent = agentOpts ? createBotAgent({ configDir: agentOpts.configDir ?? path.dirname(stateFile), tokens: agentOpts.tokens, mcpUrl: agentOpts.mcpUrl, ps, save, ...(agentOpts.node ? { node: agentOpts.node } : {}), ...(agentOpts.script ? { script: agentOpts.script } : {}) }) : null;
  const chat = createChat({ getConfig, ps, save, now, log, agent, ...chatOpts });
  const data = tools ?? createProjectTools({ projectOf: (pid) => getConfig().projects.find((p) => p.id === pid) ?? null, inboxOf });

  // ---------- sending ----------
  const apiFor = (pid) => { const tk = tokenOf(pid); return tk ? createApi(tk, fetchImpl) : null; };
  /** Send a formatted message to the paired chat. Resolves the Telegram message, or null (not paired, blocked, offline); never throws. */
  async function send(pid, kind, d, api = apiFor(pid)) {
    const s = ps(pid);
    if (!api || s.chatId == null) return null;
    const p = projectOf(pid);
    const m = formatMessage(kind, { ...d, pid, project: p?.name ?? pid }, lang(), baseUrl());
    try { return await api.sendMessage(s.chatId, m.text, m.keyboard); }
    catch (e) { s.lastError = e instanceof TgError ? e.code : "error"; if (e instanceof TgError && e.code === 401) markInvalid(pid); save(); return null; }
  }
  function markInvalid(pid) { const s = ps(pid); s.invalid = hash(tokenOf(pid) ?? ""); save(); }
  const isInvalid = (pid) => { const s = ps(pid); return !!s.invalid && s.invalid === hash(tokenOf(pid) ?? ""); };

  /** Send one open question with its option buttons; a reply to it (or a button) answers it. */
  async function sendQuestion(pid, q, api = apiFor(pid)) {
    const m = await send(pid, "question", { question: q }, api);
    if (!m?.message_id) return;
    const s = ps(pid);
    s.qmsgs[m.message_id] = q.ref;
    const ids = Object.keys(s.qmsgs);
    for (const k of ids.slice(0, Math.max(0, ids.length - KEEP_Q))) delete s.qmsgs[k];
    save();
  }

  // ---------- the fast commands: lanedeck answers itself, no AI (#95) ----------
  /** One fast command: 👀 and "typing…" on his message while it is answered, the answer replies to it, then 👍 (😢 when it failed). */
  async function fastCommand(pid, api, chatId, cmd, messageId = null) {
    const project = projectOf(pid)?.name ?? pid;
    const ack = startAck(api, chatId, messageId, { typingMs: chatOpts.typingMs ?? TYPING_MS });
    let reply = messageId;
    const out = async (html) => { const m = await api.sendMessage(chatId, html, null, reply).catch(() => null); if (m) reply = null; return m; }; // only the first message replies
    let ok = true;
    try {
      if (cmd === "questions") {
        const d = data.questionsData(pid);
        await out(questionsHead(project, d, lang()));
        for (const q of openQuestions(inboxOf(pid)?.files ?? []).slice(0, QUESTIONS_SHOWN)) await sendQuestion(pid, q, api);
      } else if (cmd === "agents") ok = !!(await out(agentsText(project, data.agentsData(pid, { limit: 40 }), lang())));
      else if (cmd === "status") ok = !!(await out(statusText(project, data.statusData(pid), lang())));
      else if (cmd === "prs") ok = !!(await out(prsText(project, data.prsData(pid), lang())));
    } catch (e) { ok = false; log("telegram: a fast command failed:", e?.code || "error"); }
    finally { ack.stop(); void ack.react(ok ? REACT.ok : REACT.fail); }
  }

  // ---------- incoming ----------
  const questionByRef = (pid, ref) => openQuestions(inboxOf(pid)?.files ?? []).find((q) => q.ref === ref) ?? null;
  async function answer(pid, q, text) {
    const box = inboxOf(pid);
    try { return writeAnswer(box?.dir, q.file, q.id, text); } catch { return { ok: false, reason: "unsafe" }; }
  }
  async function handleUpdate(pid, api, u) {
    const s = ps(pid);
    const c = classifyUpdate(u, s.chatId ?? null);
    if (c.kind === "pair") {
      if (!pairingOk(c.code, s.pairCode, s.pairExpires, now())) return;
      s.chatId = c.chatId; s.pairCode = null; s.pairExpires = null; s.lastError = null; save();
      await send(pid, "paired", {}, api);
    } else if (c.kind === "callback") {
      if (typeof c.data === "string" && c.data.startsWith("c")) return chat.onCallback(pid, api, c); // the AI chat's buttons
      const cb = decodeCb(c.data);
      const q = cb && questionByRef(pid, cb.ref);
      if (!q || !q.options.some((o) => o.letter === cb.letter)) return void (await api.answerCallback(c.id, msgText(lang(), "stale")).catch(() => {}));
      const r = await answer(pid, q, cb.letter);
      if (!r.ok) return void (await api.answerCallback(c.id, msgText(lang(), r.reason === "unsafe" ? "answerFailed" : "stale")).catch(() => {}));
      await api.answerCallback(c.id, msgText(lang(), "answerSaved")).catch(() => {});
      await api.editMessage(c.chatId, c.messageId, answeredText(c.text, cb.letter, lang())).catch(() => {});
    } else if (c.kind === "text" && c.replyTo != null && s.qmsgs[c.replyTo]) {
      const q = questionByRef(pid, s.qmsgs[c.replyTo]);
      const text = c.text.trim().slice(0, 1000);
      if (!text) return;
      const r = q ? await answer(pid, q, text) : { ok: false, reason: "notfound" };
      await api.sendMessage(c.chatId, escape(r.ok ? msgText(lang(), "answered", { answer: text.slice(0, 200) }) : msgText(lang(), r.reason === "unsafe" ? "answerFailed" : "stale")), null, c.messageId ?? null).catch(() => {});
    } else if (c.kind === "text") {
      const cmd = parseCommand(c.text)?.cmd;
      if (FAST_COMMANDS.includes(cmd)) return fastCommand(pid, api, c.chatId, cmd, c.messageId ?? null);
      await chat.onText(pid, api, c); // a command, or a message for the assistant / a session
    }
  }
  const escape = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  /** One getUpdates round: handle each update, then move (and persist) the offset. Throws TgError. */
  async function pollOnce(pid, api, signal, seconds = 25) {
    const s = ps(pid);
    const ups = await api.getUpdates(s.offset || 0, signal, seconds);
    for (const u of Array.isArray(ups) ? ups : []) {
      try { await handleUpdate(pid, api, u); } catch (e) { log("telegram: update failed:", e instanceof TgError ? e.code : "error"); }
      s.offset = Math.max(s.offset || 0, Number(u.update_id) + 1); save();
    }
    s.lastError = null;
    return ups.length;
  }

  async function runLoop(pid, ctl) {
    const api = createApi(ctl.token, fetchImpl);
    api.setMyCommands(menuOf(MENU_COMMANDS, lang())).catch(() => {}); // the "/" menu in Telegram; best effort
    let backoff = 1000;
    while (!ctl.stopped) {
      try { await pollOnce(pid, api, ctl.abort.signal); backoff = 1000; }
      catch (e) {
        if (ctl.stopped) break;
        const code = e instanceof TgError ? e.code : 0;
        if (code === 401) { markInvalid(pid); break; } // token revoked or wrong: stop until a new token is connected
        ps(pid).lastError = code || "network"; save();
        if (code === 409) await api.deleteWebhook().catch(() => {}); // a webhook set elsewhere blocks getUpdates
        await sleep(Math.max(backoff, (e.retryAfter || 0) * 1000), ctl.abort.signal);
        backoff = Math.min(backoff * 2, 60000);
      }
    }
    ctl.done = true;
  }

  /** Start / stop loops so they match the config: one per project that has a token that Telegram has not rejected. */
  function sync() {
    const cfgProjects = getConfig().projects;
    for (const [pid, ctl] of loops) {
      if (tokenOf(pid) !== ctl.token) { ctl.stopped = true; ctl.abort.abort(); loops.delete(pid); }
    }
    for (const p of cfgProjects) {
      const tk = p.telegram?.token;
      if (!tk || loops.has(p.id) || isInvalid(p.id)) continue;
      try { createApi(tk, fetchImpl); } catch { markInvalid(p.id); continue; } // a malformed token never reaches the network
      const ctl = { token: tk, stopped: false, abort: new AbortController(), done: false };
      loops.set(p.id, ctl);
      runLoop(p.id, ctl).catch((e) => log("telegram: loop ended:", e?.code || "error"));
    }
    const s = load();
    for (const pid of Object.keys(s.projects)) if (!cfgProjects.some((p) => p.id === pid && p.telegram?.token)) { delete s.projects[pid]; save(); }
  }

  // ---------- events ----------
  /** From the inbox of a project: a NEW open question goes to the chat (the bot asks him something). The first reading is only the baseline. */
  function onSnapshot(pid, snap, { silent = false } = {}) {
    if (!tokenOf(pid)) return;
    const s = ps(pid);
    const open = openQuestions(snap?.files ?? []);
    const keys = open.map((q) => `${q.file}|${q.id}`);
    const loud = s.baselined.snap && !silent;
    const fresh = open.filter((q, i) => !s.known.q.includes(keys[i]));
    s.known.q = keys;
    if (loud) for (const q of fresh) void sendQuestion(pid, q);
    s.baselined.snap = true; save();
  }

  // ---------- the settings page ----------
  /** The public status of a project's bridge: never the token. */
  function status(pid) {
    const tk = tokenOf(pid);
    const s = load().projects[pid];
    const p = projectOf(pid);
    if (!tk || !s) return { tokenSet: !!tk, connected: false, chat: chat.status(pid) };
    const valid = s.pairCode && s.pairExpires > now();
    return {
      tokenSet: true, connected: true, username: s.username ?? null, botName: s.botName ?? null, paired: s.chatId != null, invalid: isInvalid(pid),
      pairCode: valid ? s.pairCode : null, pairLink: valid && s.username ? pairLink(s.username, s.pairCode) : null, pairExpired: !!s.pairCode && !valid,
      lastError: s.lastError ?? null, chat: chat.status(pid),
    };
  }
  /** Check a token with getMe and that no OTHER project already uses this bot. Resolves the bot ({ id, username, first_name }); throws TgError or { code: "bot_in_use" }. */
  async function check(pid, token) {
    const api = createApi(token, fetchImpl);
    const me = await api.getMe();
    for (const p of getConfig().projects) if (p.id !== pid && (p.telegram?.token === token || load().projects[p.id]?.botId === me.id)) throw Object.assign(new Error("bot in use"), { code: "bot_in_use" });
    await api.deleteWebhook().catch(() => {}); // long polling needs no webhook
    return me;
  }
  /** The bot is saved in the config: fresh state with a new pairing code, and what is open now is the baseline. */
  function attach(pid, me, snapshot = inboxOf(pid)) {
    const s = (load().projects[pid] = emptyState());
    Object.assign(s, { botId: me.id, username: me.username, botName: me.first_name ?? me.username });
    newCode(pid);
    onSnapshot(pid, snapshot ?? {}, { silent: true });
    saveNow();
  }
  function newCode(pid) { const s = ps(pid); s.pairCode = newPairCode(); s.pairExpires = now() + PAIR_TTL_MS; save(); return status(pid); }
  /** The token was removed from the config: forget the chat, the offset and everything announced. */
  function detach(pid) { chat.stop(pid); delete load().projects[pid]; saveNow(); sync(); }
  async function sendTest(pid) {
    if (ps(pid).chatId == null) throw Object.assign(new Error("not paired"), { code: "not_paired" });
    const api = apiFor(pid);
    const s = ps(pid), p = projectOf(pid);
    const m = formatMessage("test", { project: p?.name ?? pid, pid }, lang());
    await api.sendMessage(s.chatId, m.text, null);
  }
  /** A main session of the project got big (server/context.mjs decides when): one message to the paired chat. Resolves true when sent. */
  async function sendContext(pid, session, level) {
    if (!tokenOf(pid) || ps(pid).chatId == null) return false;
    const c = session?.context;
    if (!c) return false;
    const m = await send(pid, "context", { name: session.name ?? session.id, level, size: shortTokens(c.tokens), limit: c.limit ? shortTokens(c.limit) : "" });
    return !!m;
  }
  function stop() { chat.stop(); for (const ctl of loops.values()) { ctl.stopped = true; ctl.abort.abort(); } loops.clear(); saveNow(); }

  /** The page's "Reset assistant": the next free message starts a new bot-agent session. */
  function resetAgent(pid) { chat.resetAgent(pid); saveNow(); }

  return { sync, status, check, attach, detach, newCode, sendTest, sendContext, onSnapshot, pollOnce, handleUpdate, stop, resetAgent, loops: () => [...loops.keys()], chat };
}
