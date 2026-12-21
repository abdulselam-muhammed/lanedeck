// Telegram bridge with a FAKE Telegram (no network): pairing, ignoring other chats, buttons that write the answer, stale buttons,
// a revoked token, the persisted offset, and that the token never appears in an error.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTelegram } from "../server/telegram/bot.mjs";
import { createApi, TgError } from "../server/telegram/api.mjs";
import { openQuestions } from "../server/telegram/logic.mjs";

const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghij";
const QFILE = "## Q1 — Pick one\n\n**Options:**\n- A) one\n- B) two\n\n**Suggested:** B — why.\n";
const ME = { id: 123456, username: "demo_bot", first_name: "Demo" };

/** A fake Telegram: records calls; `updates` is a queue handed out by getUpdates; `fail` makes every call answer that error code. */
function fake() {
  const f = { calls: [], updates: [], fail: null, urls: [] };
  f.fetch = async (url, init) => {
    f.urls.push(String(url));
    const method = String(url).split("/").pop();
    f.calls.push({ method, params: JSON.parse(init.body) });
    const reply = (obj, status = 200) => ({ status, json: async () => obj });
    if (f.fail) return reply({ ok: false, error_code: f.fail, description: "nope" }, f.fail);
    if (method === "getMe") return reply({ ok: true, result: ME });
    if (method === "getUpdates") return reply({ ok: true, result: f.updates.splice(0) });
    if (method === "sendMessage") return reply({ ok: true, result: { message_id: 100 + f.calls.length } });
    return reply({ ok: true, result: true });
  };
  return f;
}

function setup({ events, chat } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-"));
  const inbox = path.join(dir, "inbox"); fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, "01-task.md"), QFILE);
  const cfg = { ui: { lang: "en" }, projects: [{ id: "demo", name: "Demo", telegram: { token: TOKEN, ...(events ? { events } : {}), ...(chat ? { chat } : {}) } }] };
  const net = fake();
  const box = { dir: inbox, files: [{ name: "01-task.md", text: QFILE, proto: true }], agents: [] };
  const tg = createTelegram({ stateFile: path.join(dir, "telegram-state.json"), getConfig: () => cfg, inboxOf: () => box, fetchImpl: net.fetch, now: () => 1000, sleep: async () => {}, log: () => {} });
  return { dir, inbox, cfg, net, box, tg, state: () => JSON.parse(fs.readFileSync(path.join(dir, "telegram-state.json"), "utf8")) };
}
const priv = (chat, text, extra = {}) => ({ message: { message_id: 1, chat: { id: chat, type: "private" }, text, ...extra } });
const tick = () => new Promise((r) => setImmediate(r));
const pair = async (s) => {
  s.tg.attach("demo", ME);
  const code = s.tg.status("demo").pairCode;
  const api = createApi(TOKEN, s.net.fetch);
  s.net.updates.push({ update_id: 10, ...priv(42, `/start ${code}`) });
  await s.tg.pollOnce("demo", api);
  return api;
};
const cbUpdate = (id, chat, data, messageId = 5) => ({ update_id: id, callback_query: { id: `cb${id}`, from: { id: chat }, data, message: { message_id: messageId, text: "Question Q1", chat: { id: chat, type: "private" } } } });

test("pairing binds the first private chat with the right code; wrong code and other chats are ignored", async () => {
  const s = setup();
  s.tg.attach("demo", ME);
  const st = s.tg.status("demo");
  assert.equal(st.paired, false);
  assert.match(st.pairLink, /^https:\/\/t\.me\/demo_bot\?start=[a-z2-9]{12}$/);
  const api = createApi(TOKEN, s.net.fetch);
  s.net.updates.push({ update_id: 1, ...priv(7, "/start wrongcode") }, { update_id: 2, ...priv(8, `/start ${st.pairCode}`) }, { update_id: 3, ...priv(9, `/start ${st.pairCode}`) });
  await s.tg.pollOnce("demo", api);
  const after = s.tg.status("demo");
  assert.equal(after.paired, true);
  assert.equal(after.pairCode, null, "the code is one-time");
  const sent = s.net.calls.filter((c) => c.method === "sendMessage");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.chat_id, 8, "the first chat with the right code wins");
  assert.equal(sent[0].params.parse_mode, "HTML");
});

test("the update offset moves and is persisted; the token never leaves the config or the status", async () => {
  const s = setup();
  const api = await pair(s);
  s.net.updates.push({ update_id: 55, ...priv(42, "hello") });
  await s.tg.pollOnce("demo", api);
  s.tg.stop();
  assert.equal(s.state().projects.demo.offset, 56);
  assert.ok(!JSON.stringify(s.state()).includes(TOKEN));
  assert.ok(!JSON.stringify(s.tg.status("demo")).includes(TOKEN));
  assert.ok(s.net.urls.every((u) => u.startsWith("https://api.telegram.org/bot")));
  assert.equal(s.net.calls.filter((c) => c.method === "getUpdates").pop().params.offset, 11, "the next poll asks for the update after the last one");
});

test("a new question is sent with buttons; pressing one writes the answer file and edits the message", async () => {
  const s = setup();
  const api = await pair(s);
  s.tg.onSnapshot("demo", { files: [], agents: [] }); // baseline: nothing open yet
  s.net.calls.length = 0;
  s.tg.onSnapshot("demo", { files: s.box.files, agents: [] });
  await tick(); await tick();
  const q = s.net.calls.find((c) => c.method === "sendMessage");
  assert.ok(q, "question sent");
  const buttons = q.params.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((b) => b.text), ["A", "★ B"]);
  s.net.calls.length = 0;
  s.net.updates.push(cbUpdate(20, 42, buttons[1].callback_data));
  await s.tg.pollOnce("demo", api);
  assert.match(fs.readFileSync(path.join(s.inbox, "01-task.md"), "utf8"), /\n\*\*Answer:\*\* B\n$/);
  assert.deepEqual(s.net.calls.map((c) => c.method), ["getUpdates", "answerCallbackQuery", "editMessageText"]);
  assert.match(s.net.calls[2].params.text, /Answered: B/);
  assert.deepEqual(s.net.calls[2].params.reply_markup, { inline_keyboard: [] }, "the buttons are removed");
});

test("a stale button (question already answered) gets a friendly reply and writes nothing", async () => {
  const s = setup();
  const api = await pair(s);
  const [q] = openQuestions(s.box.files);
  const answered = QFILE + "\n**Answer:** A\n";
  fs.writeFileSync(path.join(s.inbox, "01-task.md"), answered);
  s.box.files = [{ name: "01-task.md", text: answered, proto: true }];
  s.net.calls.length = 0;
  s.net.updates.push(cbUpdate(30, 42, `q:${q.ref}:A`));
  await s.tg.pollOnce("demo", api);
  assert.match(s.net.calls.find((c) => c.method === "answerCallbackQuery").params.text, /no longer open/);
  assert.equal(s.net.calls.some((c) => c.method === "editMessageText"), false);
  assert.equal((fs.readFileSync(path.join(s.inbox, "01-task.md"), "utf8").match(/\*\*Answer:\*\*/g) || []).length, 1);
});

test("a button that raced with the file (snapshot still open, file already answered) is stale too", async () => {
  const s = setup();
  const api = await pair(s);
  const [q] = openQuestions(s.box.files);
  fs.writeFileSync(path.join(s.inbox, "01-task.md"), QFILE + "\n**Answer:** A\n"); // snapshot in `box` is old
  s.net.calls.length = 0;
  s.net.updates.push(cbUpdate(31, 42, `q:${q.ref}:B`));
  await s.tg.pollOnce("demo", api);
  assert.match(s.net.calls.find((c) => c.method === "answerCallbackQuery").params.text, /no longer open/);
  assert.equal((fs.readFileSync(path.join(s.inbox, "01-task.md"), "utf8").match(/\*\*Answer:\*\*/g) || []).length, 1);
});

test("a button from another chat does nothing at all", async () => {
  const s = setup();
  const api = await pair(s);
  const [q] = openQuestions(s.box.files);
  s.net.calls.length = 0;
  s.net.updates.push(cbUpdate(40, 99, `q:${q.ref}:A`));
  await s.tg.pollOnce("demo", api);
  assert.deepEqual(s.net.calls.map((c) => c.method), ["getUpdates"]);
  assert.equal(fs.readFileSync(path.join(s.inbox, "01-task.md"), "utf8"), QFILE);
});

test("a reply to a question message sets the answer text", async () => {
  const s = setup();
  const api = await pair(s);
  s.tg.onSnapshot("demo", { files: [], agents: [] });
  s.net.calls.length = 0;
  s.tg.onSnapshot("demo", { files: s.box.files, agents: [] });
  await tick(); await tick();
  const sentId = 100 + s.net.calls.findIndex((c) => c.method === "sendMessage") + 1;
  s.net.updates.push({ update_id: 50, ...priv(42, "Use C <please>", { reply_to_message: { message_id: sentId } }) });
  await s.tg.pollOnce("demo", api);
  assert.match(fs.readFileSync(path.join(s.inbox, "01-task.md"), "utf8"), /\*\*Answer:\*\* Use C <please>\n$/);
});

test("the bot is quiet: no 'agent done', 'PR ready' or 'CI failed'; a new question is still sent, once; the first reading is a baseline", async () => {
  const s = setup();
  await pair(s);
  const agent = { id: "a1", name: "Agent <one>", state: "done", lastAt: 900 };
  s.tg.onSnapshot("demo", { files: [], agents: [] });
  s.net.calls.length = 0;
  s.tg.onSnapshot("demo", { files: s.box.files, agents: [agent] });
  await tick(); await tick();
  const sent = s.net.calls.filter((c) => c.method === "sendMessage");
  assert.equal(sent.length, 1, "only the question");
  assert.match(sent[0].params.text, /Question Q1/);
  assert.ok(sent[0].params.reply_markup.inline_keyboard.length, "with its option buttons");
  assert.ok(!/Agent/.test(sent[0].params.text));
  s.tg.onSnapshot("demo", { files: s.box.files, agents: [agent] });
  await tick();
  assert.equal(s.net.calls.filter((c) => c.method === "sendMessage").length, 1, "never twice");
  assert.equal(typeof s.tg.onBoard, "undefined", "no PR/CI announcements any more");
});

test("old configs with an events object stay valid and the keys are ignored (a question is sent even if it was switched off)", async () => {
  const s = setup({ events: { question: false, done: true, prReady: true, ciFailed: false } });
  await pair(s);
  assert.equal("events" in s.tg.status("demo"), false, "no toggles in the status");
  s.tg.onSnapshot("demo", { files: [], agents: [] });
  s.net.calls.length = 0;
  s.tg.onSnapshot("demo", { files: s.box.files, agents: [{ id: "a1", name: "x", state: "done", lastAt: 900 }] });
  await tick(); await tick();
  assert.equal(s.net.calls.filter((c) => c.method === "sendMessage").length, 1);
  const { checkSettings } = await import("../server/config.mjs");
  const base = { ui: { lang: "en" }, projects: [{ id: "demo", name: "Demo", telegram: { token: TOKEN, events: { done: false, question: true, prReady: false, ciFailed: true }, chat: { enabled: true, timeoutMin: 10 } } }] };
  assert.equal(checkSettings(base).ok, true, "an old config is still accepted");
  base.projects[0].telegram = { token: TOKEN };
  assert.equal(checkSettings(base).ok, true, "and one without events too");
});

test("a fast command reacts 👀 then 👍 on his message and its answer replies to it", async () => {
  const s = setup();
  const api = await pair(s);
  s.net.calls.length = 0;
  s.net.updates.push({ update_id: 20, ...priv(42, "/status", { message_id: 77 }) });
  await s.tg.pollOnce("demo", api);
  await tick(); await tick();
  const re = s.net.calls.filter((c) => c.method === "setMessageReaction").map((c) => [c.params.message_id, c.params.reaction[0]?.emoji]);
  assert.deepEqual(re, [[77, "👀"], [77, "👍"]]);
  const ans = s.net.calls.find((c) => c.method === "sendMessage");
  assert.equal(ans.params.reply_to_message_id, 77);
  assert.ok(s.net.calls.some((c) => c.method === "sendChatAction" && c.params.action === "typing"));
});

test("401 marks the bot invalid and stops the loop", async () => {
  const s = setup();
  s.tg.attach("demo", ME);
  s.net.fail = 401;
  s.tg.sync();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.tg.status("demo").invalid, true);
  s.tg.sync();
  assert.equal(s.net.calls.filter((c) => c.method === "getUpdates").length, 1, "no new loop for a rejected token");
  assert.deepEqual(s.net.calls.find((c) => c.method === "setMyCommands")?.params.commands.map((c) => c.command), ["questions", "agents", "status", "prs", "sessions", "new", "stop", "help"], "the bot's command menu is set when its loop starts");
  s.tg.stop();
});

test("api errors never contain the token or the URL; a malformed token never reaches the network", async () => {
  const leaky = async () => { throw new Error(`boom https://api.telegram.org/bot${TOKEN}/x`); };
  await assert.rejects(() => createApi(TOKEN, leaky).getMe(), (e) => e instanceof TgError && !e.message.includes(TOKEN) && e.code === 0);
  assert.throws(() => createApi("not-a-token"), (e) => e instanceof TgError && e.code === 401);
});

test("check refuses a bot another project already uses; detach forgets everything", async () => {
  const s = setup();
  s.cfg.projects.push({ id: "other", name: "Other", telegram: null });
  s.tg.attach("demo", ME);
  await assert.rejects(() => s.tg.check("other", TOKEN), (e) => e.code === "bot_in_use");
  s.cfg.projects[0].telegram = null;
  s.tg.detach("demo");
  assert.equal(s.tg.status("demo").connected, false);
  assert.equal(s.state().projects.demo, undefined);
  s.tg.stop();
});
