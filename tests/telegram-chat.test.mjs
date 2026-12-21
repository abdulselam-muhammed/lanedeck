// "Chat with the AI from Telegram" (#90). The pure parts (commands, button data, idle/busy, which session, the stream-json reader,
// message splitting and escaping) and the whole path with a FAKE Telegram and a FAKE Claude CLI (tests/fixtures/fake-claude.mjs):
// no real Claude run and no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTelegram } from "../server/telegram/bot.mjs";
import { createApi } from "../server/telegram/api.mjs";
import { resolveClaude, runArgs, listSessions } from "../server/telegram/chat.mjs";
import {
  answerMessages, chatSettings, createStreamParser, decodeChatCb, encodeChatCb, finalMessages, formatDuration, MSG_LIMIT, parseCommand, pickTarget,
  projectDirName, sessionInfo, sessionState, splitText, STALE_MS,
} from "../server/telegram/chat-logic.mjs";
import { escapeHtml } from "../server/telegram/logic.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");
const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghij";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";

// ---------- rows of a transcript ----------
const prompt = (text, extra = {}) => ({ type: "user", message: { role: "user", content: text }, ...extra });
const said = (text) => ({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
const calls = (name) => ({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name, input: {} }] } });
const result = () => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });

test("commands: /sessions, /stop, /help (and /start) are the bot's; every other text, other slash commands too, goes to the AI", () => {
  assert.deepEqual(parseCommand("/sessions"), { cmd: "sessions" });
  assert.deepEqual(parseCommand("  /sessions@demo_bot "), { cmd: "sessions" });
  assert.deepEqual(parseCommand("/STOP"), { cmd: "stop" });
  assert.deepEqual(parseCommand("/start abc"), { cmd: "help" });
  assert.deepEqual(parseCommand("/help"), { cmd: "help" });
  assert.equal(parseCommand("/compact"), null);
  assert.equal(parseCommand("please /stop that"), null);
  assert.equal(parseCommand("/stopper"), null);
  assert.equal(parseCommand(""), null);
});

test("button data: round trip, at most 64 bytes, and nothing else is accepted", () => {
  for (const [k, a] of [["choose", S1], ["choose", "auto"], ["queue", "0a1b2c3d"], ["stop", ""]]) {
    const d = encodeChatCb(k, a);
    assert.ok(Buffer.byteLength(d) <= 64);
    assert.deepEqual(decodeChatCb(d), { kind: k, arg: a });
  }
  assert.throws(() => encodeChatCb("choose", "../x"));
  assert.throws(() => encodeChatCb("queue", "zz"));
  for (const bad of ["cs:../../x", "cq:12345678; rm", "cs:", "q:abcdef01:A", "cx ", null, 5]) assert.equal(decodeChatCb(bad), null);
});

test("idle or busy from the transcript's last rows", () => {
  const now = 10 * STALE_MS;
  const fresh = now - 1000, old = now - STALE_MS - 1;
  assert.equal(sessionState([prompt("hi"), said("hello")], fresh, now), "idle");
  assert.equal(sessionState([said("hello"), prompt("do it")], fresh, now), "busy", "a prompt not answered yet");
  assert.equal(sessionState([prompt("go"), calls("Bash")], fresh, now), "busy", "a tool runs or waits for a permission");
  assert.equal(sessionState([prompt("go"), calls("Bash"), result()], fresh, now), "busy", "the AI still has to read the result");
  assert.equal(sessionState([prompt("go"), calls("Bash")], old, now), "idle", "stale: the window was closed mid-turn");
  assert.equal(sessionState([prompt("go"), prompt("[Request interrupted by user]")], fresh, now), "idle");
  assert.equal(sessionState([said("x"), prompt("<command-name>/clear</command-name>")], fresh, now), "idle");
  assert.equal(sessionState([said("x"), prompt("<local-command-stdout>ok</local-command-stdout>")], fresh, now), "idle");
  assert.equal(sessionState([said("done"), prompt("a note", { isMeta: true }), { type: "last-prompt" }], fresh, now), "idle", "meta and other rows do not count");
  assert.equal(sessionState([said("done"), prompt("sub", { isSidechain: true })], fresh, now), "idle");
  assert.equal(sessionState([], fresh, now), "idle");
});

test("a session's name and folder", () => {
  const head = [prompt("<system-reminder>x</system-reminder>"), prompt("Fix the login page", { cwd: "/w/demo-app" }), { type: "summary", summary: "Login fixes" }];
  assert.deepEqual(sessionInfo(head, []), { title: "Login fixes", cwd: "/w/demo-app", turns: 2 });
  assert.equal(sessionInfo(head, [{ type: "custom-title", customTitle: "My session" }]).title, "My session");
  assert.equal(sessionInfo([prompt("Fix the login page")], []).title, "Fix the login page");
  assert.equal(projectDirName("C:\\Users\\alice\\demo-app"), "C--Users-alice-demo-app");
  assert.equal(projectDirName("/home/bob/demo.app"), "-home-bob-demo-app");
});

test("which session a message goes to", () => {
  const sessions = [{ id: S1, state: "busy" }, { id: S2, state: "idle" }, { id: S3, state: "idle" }];
  assert.deepEqual(pickTarget({ replyTo: 7, msgMap: { 7: S3 }, chosen: S1, sessions }), { id: S3, why: "reply" });
  assert.deepEqual(pickTarget({ replyTo: 8, msgMap: { 7: S3 }, chosen: S1, sessions }), { id: S1, why: "chosen" }, "a reply to another message falls through");
  assert.deepEqual(pickTarget({ chosen: "gone", sessions }), { id: S2, why: "latest" });
  assert.deepEqual(pickTarget({ sessions }), { id: S2, why: "latest" }, "the newest IDLE one, not the newest");
  assert.deepEqual(pickTarget({ replyTo: 7, msgMap: { 7: "33333333-0000-4000-8000-000000000000" }, sessions }), { id: S2, why: "latest" }, "a session that is no longer listed");
  assert.deepEqual(pickTarget({ sessions: [{ id: S1, state: "busy" }] }), { id: S1, why: "busy" });
  assert.equal(pickTarget({ sessions: [] }), null);
});

/** The fake CLI's output for a message, as one string. */
async function fakeOutput(msg) {
  const { spawnSync } = await import("node:child_process");
  return spawnSync(process.execPath, [FAKE, ...runArgs(S1)], { input: msg, encoding: "utf8" }).stdout;
}

test("stream-json: lines split anywhere, deltas not doubled by the whole message, a subagent's text skipped", async () => {
  const out = await fakeOutput("hello");
  for (const size of [1, 7, 4096]) {
    const p = createStreamParser();
    for (let i = 0; i < out.length; i += size) p.push(out.slice(i, i + size));
    p.end();
    assert.equal(p.text(), "You said: hello <&>");
    assert.equal(p.tools, 1);
    assert.equal(p.denied, 1);
    assert.equal(p.sessionId, S1);
    assert.deepEqual(p.result, { ok: true, subtype: "success", text: "You said: hello <&>" });
    assert.equal(p.bad, 0);
  }
});

test("stream-json without partial messages, CRLF lines, a broken line, and an error result", () => {
  const p = createStreamParser();
  const lines = [
    { type: "assistant", message: { id: "a", content: [{ type: "text", text: "First." }] } },
    { type: "assistant", message: { id: "a", content: [{ type: "tool_use", id: "x", name: "Read" }] } },
    { type: "assistant", message: { id: "b", content: [{ type: "text", text: "Second." }] } },
  ].map((j) => JSON.stringify(j)).join("\r\n") + "\r\n{not json\n";
  p.push(lines);
  p.push(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));
  assert.equal(p.text(), "First.\n\nSecond.");
  p.end();
  assert.equal(p.bad, 1);
  assert.equal(p.tools, 1);
  assert.deepEqual(p.result, { ok: false, subtype: "error_max_turns", text: "" });
  const q = createStreamParser();
  q.push(JSON.stringify({ type: "result", subtype: "success", result: "only the result" }) + "\n");
  assert.equal(q.text(), "only the result", "no text block: the result's text");
});

test("splitting: every escaped piece fits, nothing is lost, an entity or an emoji is never cut", () => {
  const raw = ("a&b <tag> " + "x".repeat(50) + "\n").repeat(200) + "😀".repeat(300);
  const parts = splitText(raw, 500);
  assert.ok(parts.length > 5);
  for (const p of parts) assert.ok(escapeHtml(p).length <= 500, `piece of ${escapeHtml(p).length}`);
  assert.equal(parts.join("").replace(/\s/g, ""), raw.replace(/\s/g, ""));
  for (const p of parts) assert.ok(!/[\ud800-\udbff]$/.test(p) && !/^[\udc00-\udfff]/.test(p), "no half emoji");
  assert.deepEqual(splitText("short"), ["short"]);
  assert.deepEqual(splitText(""), [""]);
});

test("answer messages: the name first, escaped text, the footer last (own message when it does not fit)", () => {
  const [one] = answerMessages({ title: "Fix <login>", text: "a < b & c", footer: "Tools used: 2 · 3s" });
  assert.equal(one, "<b>Fix &lt;login&gt;</b>\na &lt; b &amp; c\n\n<i>Tools used: 2 · 3s</i>");
  assert.equal(answerMessages({ title: "T", text: "" })[0], "<b>T</b>\n…");
  const long = answerMessages({ title: "T", text: "y ".repeat(MSG_LIMIT), footer: "end" });
  assert.ok(long.length >= 2);
  for (const m of long) assert.ok(m.length <= MSG_LIMIT);
  assert.match(long[long.length - 1], /<i>end<\/i>$/);
  const exact = answerMessages({ title: "T", text: "z".repeat(MSG_LIMIT - "<b>T</b>\n".length - 5), footer: "the footer" });
  assert.equal(exact.length, 2);
  assert.equal(exact[exact.length - 1], "<i>the footer</i>");
});

test("final messages: the clean answer, escaped, split only past the limit, the footer only for errors", () => {
  assert.deepEqual(finalMessages({ text: "a < b & c" }), ["a &lt; b &amp; c"]);
  assert.deepEqual(finalMessages({ text: "partial", footer: "Failed (x) · 3s" }), ["partial\n\n<i>Failed (x) · 3s</i>"]);
  assert.deepEqual(finalMessages({ text: "", footer: "Stopped · 1s" }), ["<i>Stopped · 1s</i>"]);
  assert.deepEqual(finalMessages({ text: "" }), []);
  const long = finalMessages({ text: "y ".repeat(MSG_LIMIT), footer: "end" });
  assert.ok(long.length >= 2);
  for (const m of long) assert.ok(m.length <= MSG_LIMIT);
  assert.match(long[long.length - 1], /<i>end<\/i>$/);
});

test("small helpers: duration, chat settings, the CLI arguments", () => {
  assert.equal(formatDuration(4200), "4s");
  assert.equal(formatDuration(65000), "1m 05s");
  assert.equal(formatDuration(3723000), "1h 02m");
  assert.deepEqual(chatSettings(null), { enabled: false, timeoutMin: 15 });
  assert.deepEqual(chatSettings({ chat: { enabled: true, timeoutMin: 30 } }), { enabled: true, timeoutMin: 30 });
  assert.deepEqual(chatSettings({ chat: { enabled: "yes", timeoutMin: 999 } }), { enabled: false, timeoutMin: 15 });
  const a = runArgs(S1);
  assert.deepEqual(a, ["-p", "--resume", S1, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompts", "none"]);
  assert.ok(!a.some((x) => /dangerously|bypass|skip-permissions|fork-session/i.test(x)), "never a permission bypass, never a fork");
});

test("finding the CLI: a configured script runs with node, a .cmd shim is replaced by the claude.exe it points to", () => {
  assert.deepEqual(resolveClaude("/x/fake.mjs"), { file: process.execPath, pre: ["/x/fake.mjs"] });
  assert.deepEqual(resolveClaude("/usr/bin/claude"), { file: "/usr/bin/claude", pre: [] });
  assert.equal(resolveClaude("C:/x/claude.cmd"), null, "a .cmd needs a shell: refused");
  const shim = path.join("C:", "npm", "claude.cmd");
  const exe = path.join("C:", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  assert.deepEqual(resolveClaude(null, { win: true, found: () => [path.join("C:", "npm", "claude"), shim], exists: (p) => p === exe }), { file: exe, pre: [] });
  assert.deepEqual(resolveClaude(null, { win: true, found: () => ["C:/a/claude.exe"], exists: () => false }), { file: "C:/a/claude.exe", pre: [] });
  assert.equal(resolveClaude(null, { win: true, found: () => [], exists: () => false, home: "C:/h" }), null);
  assert.deepEqual(resolveClaude(null, { win: false, found: () => ["/usr/local/bin/claude"] }), { file: "/usr/local/bin/claude", pre: [] });
});

// ---------- the whole path: fake Telegram, fake CLI ----------
function fakeTelegram() {
  const f = { calls: [], updates: [], next: 500 };
  f.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const params = JSON.parse(init.body);
    f.calls.push({ method, params });
    const reply = (obj) => ({ status: 200, json: async () => obj });
    if (method === "getMe") return reply({ ok: true, result: { id: 1, username: "demo_bot", first_name: "Demo" } });
    if (method === "getUpdates") return reply({ ok: true, result: f.updates.splice(0) });
    if (method === "sendMessage") { const id = f.next++; f.calls.at(-1).id = id; return reply({ ok: true, result: { message_id: id } }); }
    return reply({ ok: true, result: true });
  };
  f.sent = () => f.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
  f.lastText = () => f.sent().at(-1)?.params.text ?? "";
  f.reactions = () => f.calls.filter((c) => c.method === "setMessageReaction").map((c) => [c.params.message_id, c.params.reaction[0]?.emoji ?? null]);
  f.typing = () => f.calls.filter((c) => c.method === "sendChatAction" && c.params.action === "typing").length;
  return f;
}
const until = async (cond, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); } };
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function setup({ enabled = true, claude, timeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgchat-"));
  const repo = path.join(dir, "demo-app"); fs.mkdirSync(repo);
  const cdir = path.join(dir, "claude", projectDirName(repo)); fs.mkdirSync(cdir, { recursive: true });
  const logFile = path.join(dir, "fake-cli.jsonl");
  process.env.FAKE_CLAUDE_LOG = logFile;
  const write = (sid, rows, ageMs = 0) => { const f = path.join(cdir, `${sid}.jsonl`); fs.writeFileSync(f, jsonl(rows)); const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t); };
  // S1 newest and idle; S2 older and busy (a prompt being worked on); S3 oldest and idle
  write(S3, [prompt("Old work", { cwd: repo }), said("ok")], 30000);
  write(S2, [{ type: "custom-title", customTitle: "Busy one" }, prompt("Long task", { cwd: repo })], 20000);
  write(S1, [prompt("Fix the login page", { cwd: repo }), said("Done.")], 10000);
  const cfg = { ui: { lang: "en" }, tools: {}, projects: [{ id: "demo", name: "Demo", repoPath: repo, claudeProjectDir: cdir, telegram: { token: TOKEN, chat: { enabled, timeoutMin: 15 } } }] };
  const net = fakeTelegram();
  const tg = createTelegram({
    stateFile: path.join(dir, "telegram-state.json"), getConfig: () => cfg, inboxOf: () => ({ dir: null, files: [], agents: [] }), fetchImpl: net.fetch, sleep: async () => {}, log: () => {},
    chat: { claude: claude ?? (() => ({ file: process.execPath, pre: [FAKE] })), typingMs: 20, queueTickMs: 30, timeoutMs },
  });
  const runs = () => { try { return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { dir, repo, cdir, cfg, net, tg, write, runs, state: async () => { await new Promise((r) => setTimeout(r, 350)); return JSON.parse(fs.readFileSync(path.join(dir, "telegram-state.json"), "utf8")); } }; // the state file is saved 300 ms after a change
}
const priv = (id, text, extra = {}) => ({ update_id: id, message: { message_id: id, chat: { id: 42, type: "private" }, text, ...extra } });
const press = (id, data, messageId = 1) => ({ update_id: id, callback_query: { id: `cb${id}`, from: { id: 42 }, data, message: { message_id: messageId, text: "x", chat: { id: 42, type: "private" } } } });
async function paired(s) {
  s.tg.attach("demo", { id: 1, username: "demo_bot", first_name: "Demo" });
  const api = createApi(TOKEN, s.net.fetch);
  s.net.updates.push(priv(1, `/start ${s.tg.status("demo").pairCode}`));
  await s.tg.pollOnce("demo", api);
  s.net.calls.length = 0;
  return async (...ups) => { s.net.updates.push(...ups); await s.tg.pollOnce("demo", api); };
}
const idle = (s) => !s.tg.chat.running("demo");

test("a message continues the latest idle session: resume (no fork), stdin, its folder, streamed and escaped, footer, logged", async () => {
  const s = setup();
  const send = await paired(s);
  await send(priv(2, "hello"));
  await until(() => idle(s) && s.runs().length === 1);
  const run = s.runs()[0];
  assert.deepEqual(run.args, runArgs(S1), "the newest idle session, never S2 (busy)");
  assert.equal(run.stdin, "hello");
  assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(s.repo));
  // #104: no placeholder, no edits, no Stop button: one clean message replying to his message
  assert.deepEqual(s.net.calls.filter((c) => c.method === "editMessageText"), [], "no streamed edits");
  const sent = s.net.sent();
  assert.equal(sent.length, 1, "exactly one message: no placeholder");
  const first = sent[0];
  assert.equal(first.method, "sendMessage");
  assert.equal(first.params.reply_to_message_id, 2, "it replies to his message");
  assert.equal(first.params.reply_markup, undefined, "no Stop button");
  assert.match(first.params.text, /^You said: hello &lt;&amp;&gt;/);
  assert.ok(!first.params.text.includes("Fix the login page") && !first.params.text.includes("Tools used"), "no title line and no footer");
  assert.match(first.params.text, /<i>1 action\(s\) refused: they need a permission<\/i>$/);
  assert.ok(!first.params.text.includes("subagent text"));
  // 👀 on his message first, typing while it works, 👍 at the end
  assert.deepEqual(s.net.reactions(), [[2, "👀"], [2, "👍"]]);
  assert.ok(s.net.typing() >= 1, "the typing action was sent");
  const log = (await s.state()).projects.demo.chat.log;
  assert.equal(log.length, 1);
  assert.deepEqual({ sid: log[0].sid, ok: log[0].ok, error: log[0].error, tools: log[0].tools }, { sid: S1, ok: true, error: null, tools: 1 });
  assert.equal(s.tg.status("demo").chat.log[0].ok, true);
  // a reply to the answer goes to the same session
  s.write(S3, [prompt("Old work", { cwd: s.repo }), said("ok")], 0); // S3 is now the newest idle one
  await send(priv(3, "and more", { reply_to_message: { message_id: first.id } }));
  await until(() => idle(s) && s.runs().length === 2);
  assert.equal(s.runs()[1].args[2], S1, "the reply targets the session of the replied message, not the newest");
});

test("chatting is off by default: the bot says so and runs nothing; /help explains", async () => {
  const s = setup({ enabled: false });
  const send = await paired(s);
  await send(priv(2, "hello"), priv(3, "/sessions"));
  assert.equal(s.runs().length, 0);
  assert.equal(s.net.sent().length, 2);
  assert.match(s.net.sent()[0].params.text, /is off for this project/);
  await send(priv(4, "/help"));
  assert.match(s.net.lastText(), /\/sessions picks the session[\s\S]*reloads\.[\s\S]*is off/);
});

test("/sessions lists the recent ones with buttons; a choice is remembered; a busy one offers the queue, which runs once it is idle", async () => {
  const s = setup();
  const send = await paired(s);
  await send(priv(2, "/sessions"));
  const list = s.net.sent()[0].params;
  assert.match(list.text, /1\. Fix the login page · waiting ·[\s\S]*2\. Busy one · working ·[\s\S]*3\. Old work · waiting/);
  const btns = list.reply_markup.inline_keyboard.flat();
  assert.deepEqual(btns.map((b) => b.callback_data), [`cs:${S1}`, `cs:${S2}`, `cs:${S3}`, "cs:auto"]);
  await send(press(3, `cs:${S2}`));
  assert.equal((await s.state()).projects.demo.chat.chosen, S2);
  s.net.calls.length = 0;
  await send(priv(4, "queued message"));
  assert.equal(s.runs().length, 0, "S2 is busy: nothing runs");
  const busy = s.net.sent()[0].params;
  assert.match(busy.text, /"Busy one" is working right now/);
  const q = busy.reply_markup.inline_keyboard[0][0];
  assert.equal(q.text, "Queue it");
  await send(press(5, q.callback_data, 777));
  assert.equal(s.tg.status("demo").chat.queued, 1);
  assert.ok(s.net.calls.some((c) => c.method === "editMessageText" && c.params.message_id === 777 && /Queued \(1 waiting\)/.test(c.params.text)));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.runs().length, 0, "still busy: still waiting");
  s.write(S2, [{ type: "custom-title", customTitle: "Busy one" }, prompt("Long task", { cwd: s.repo }), said("finished")]); // it ends its turn
  await until(() => s.runs().length === 1 && idle(s));
  assert.equal(s.runs()[0].args[2], S2);
  assert.equal(s.runs()[0].stdin, "queued message");
  assert.equal(s.tg.status("demo").chat.queued, 0);
  const later = s.net.sent().at(-1);
  assert.equal(later.params.reply_to_message_id, 4, "the answer of a queued message replies to the ORIGINAL message");
  assert.ok(s.net.reactions().some(([id, e]) => id === 4 && e === "👀") && s.net.reactions().at(-1)[0] === 4, "the original message gets the reactions when it finally runs");
  await send(press(6, q.callback_data));
  assert.match(s.net.calls.filter((c) => c.method === "answerCallbackQuery").at(-1).params.text, /no longer waiting/, "a queue button works once");
});

test("one run per project: a second message while one runs offers the queue; /stop kills only that run and empties the queue", async () => {
  const s = setup();
  const send = await paired(s);
  await send(priv(2, "hang"));
  await until(() => s.runs().length === 1);
  await send(priv(3, "second"));
  assert.match(s.net.lastText(), /still running/);
  const tok = s.net.sent().at(-1).params.reply_markup.inline_keyboard[0][0].callback_data;
  await send(press(4, tok));
  assert.equal(s.tg.status("demo").chat.queued, 1);
  assert.ok(s.tg.status("demo").chat.running);
  await send(priv(5, "/stop"));
  await until(() => idle(s));
  assert.ok(s.net.sent().some((c) => /Stopping the running answer\. 1 queued message\(s\) dropped\./.test(c.params.text)));
  const stopped = s.net.sent().find((c) => /<i>Stopped · \d+s<\/i>$/.test(c.params.text));
  assert.ok(stopped, "the stopped run ends with one short line");
  assert.equal(stopped.params.reply_to_message_id, 2);
  assert.equal(s.net.reactions().at(-1)[1], null, "a stopped run clears the reaction (not a failure)");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.runs().length, 1, "the dropped message never ran");
  assert.equal((await s.state()).projects.demo.chat.log.at(-1).error, "stopped");
});

test("the Stop button, the timeout, a failed run, a long answer and an older CLI", async () => {
  const t = setup({ timeoutMs: 300 });
  const sendT = await paired(t);
  await sendT(priv(2, "hang"));
  await until(() => idle(t) && t.runs().length === 1);
  assert.match(t.net.lastText(), /<i>Stopped: no answer within 15 min<\/i>$/);
  assert.equal(t.net.reactions().at(-1)[1], "😢", "an error ends with 😢 and a short error line");
  assert.equal((await t.state()).projects.demo.chat.log.at(-1).error, "timeout");

  const s = setup(); // the env of the fake CLI now points to this setup's log
  const send = await paired(s);
  await send(priv(3, "fail"));
  await until(() => idle(s) && s.runs().length === 1);
  assert.match(s.net.lastText(), /Failed \(error_during_execution\)/);
  assert.deepEqual(s.net.reactions().map((r) => r[1]), ["👀", "😢"]);
  assert.equal((await s.state()).projects.demo.chat.log.at(-1).ok, false);

  s.net.calls.length = 0;
  await send(priv(4, "long"));
  await until(() => idle(s) && s.runs().length === 2);
  const parts = s.net.sent().filter((c) => c.method === "sendMessage");
  assert.ok(parts.length >= 3, "9000 characters need three messages");
  for (const c of s.net.sent()) assert.ok(c.params.text.length <= 4096);
  assert.equal(parts[0].params.reply_to_message_id, 4, "the first part replies to his message");
  assert.equal(parts[1].params.reply_to_message_id, undefined, "the others just follow");

  await send(priv(5, "old-cli"));
  await until(() => idle(s) && s.runs().length === 4);
  assert.ok(s.runs()[2].args.includes("--permission-prompts"));
  assert.ok(!s.runs()[3].args.includes("--permission-prompts"), "once more without the flag the old CLI does not know");
  assert.match(s.net.lastText(), /You said: old-cli/);

  const s2 = setup();
  const send2 = await paired(s2);
  await send2(priv(2, "hang"));
  await until(() => s2.runs().length === 1);
  await send2(press(3, "cx"));
  await until(() => idle(s2));
  assert.match(s2.net.lastText(), /Stopped/);
});

test("an agent that finishes sends nothing: notifications stay in lanedeck", async () => {
  const s = setup();
  await paired(s);
  s.tg.onSnapshot("demo", { files: [], agents: [] }); // baseline
  s.tg.onSnapshot("demo", { files: [], agents: [{ id: "a1", name: "demo agent", state: "done", session: S3, lastAt: Date.now() }] });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.net.sent().length, 0);
});

test("a reaction or typing that Telegram refuses never breaks the answer", async () => {
  const s = setup();
  const send = await paired(s);
  const base = s.net.fetch;
  s.net.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    if (method === "setMessageReaction" || method === "sendChatAction") { s.net.calls.push({ method, params: JSON.parse(init.body) }); return { status: 400, json: async () => ({ ok: false, error_code: 400, description: "REACTION_INVALID" }) }; }
    return base(url, init);
  };
  await send(priv(2, "hello"));
  await until(() => idle(s) && s.runs().length === 1);
  assert.match(s.net.lastText(), /You said: hello/);
});

test("no CLI and no folder: a clear message and a logged error, nothing runs", async () => {
  const s = setup({ claude: () => null });
  const send = await paired(s);
  await send(priv(2, "hello"));
  assert.match(s.net.lastText(), /Claude Code was not found on this computer/);
  assert.equal((await s.state()).projects.demo.chat.log.at(-1).error, "cli_missing");
  const t = setup();
  fs.rmSync(t.repo, { recursive: true });
  const send2 = await paired(t);
  await send2(priv(2, "hello"));
  assert.match(t.net.lastText(), /was not found on this computer/);
  assert.equal(t.runs().length, 0);
});

test("listing sessions reads only top-level transcripts and skips empty ones", () => {
  const s = setup();
  fs.mkdirSync(path.join(s.cdir, S1, "subagents"), { recursive: true });
  fs.writeFileSync(path.join(s.cdir, S1, "subagents", "agent-x.jsonl"), jsonl([prompt("sub")]));
  fs.writeFileSync(path.join(s.cdir, "44444444-4444-4444-8444-444444444444.jsonl"), jsonl([{ type: "last-prompt" }]));
  fs.writeFileSync(path.join(s.cdir, "not-a-session.jsonl"), jsonl([prompt("x")]));
  const list = listSessions(s.cdir);
  assert.deepEqual(list.map((x) => [x.id, x.state, x.title]), [[S1, "idle", "Fix the login page"], [S2, "busy", "Busy one"], [S3, "idle", "Old work"]]);
  assert.deepEqual(listSessions(path.join(s.dir, "missing")), []);
});
