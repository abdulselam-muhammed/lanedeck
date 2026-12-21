// Telegram bridge, pure parts: escaping, message text, question parsing, button data, pairing, update routing, answer writing.
import test from "node:test";
import assert from "node:assert/strict";
import {
  answeredText, classifyUpdate, decodeCb, encodeCb, escapeHtml, formatMessage, keyboardOf, newPairCode, openQuestions, pairingOk, refOf, startCode,
} from "../server/telegram/logic.mjs";
import { withAnswer } from "../server/telegram/answer.mjs";

const FILE = `# Task

## Q1 \u2014 Which <mail> provider & plan?
Why it matters.

**Options:**
- A) Postmark \u2014 simple
- B) SES \u2014 cheap

**Suggested:** B \u2014 we send little mail.

## Q2 \u2014 Already answered?
**Answer:** yes

## Q3 \u2014 Free text
No options here.
`;
const files = [{ name: "01-mail.md", text: FILE, proto: true }, { name: "00-README.md", text: "## Q9 \u2014 not me", proto: true }, { name: "legacy.md", text: "## Q5 \u2014 old", proto: false }];

test("escapeHtml escapes the three special characters", () => {
  assert.equal(escapeHtml("<b>a & b</b>"), "&lt;b&gt;a &amp; b&lt;/b&gt;");
});

test("openQuestions: open ones only, options and suggestion read, README and legacy files skipped", () => {
  const qs = openQuestions(files);
  assert.deepEqual(qs.map((q) => q.id), ["Q1", "Q3"]);
  assert.deepEqual(qs[0].options.map((o) => o.letter), ["A", "B"]);
  assert.equal(qs[0].suggested, "B");
  assert.equal(qs[1].options.length, 0);
  assert.equal(qs[0].ref, refOf("01-mail.md", "Q1"));
});

test("callback data round-trips and stays within 64 bytes; foreign data is rejected", () => {
  const data = encodeCb(refOf("some-very-long-file-name-that-does-not-matter.md", "QQ99"), "C");
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual(decodeCb(data), { ref: data.slice(2, 10), letter: "C" });
  for (const bad of [null, "", "x:1:2", "q:zzzzzzzz:A", "q:0123456789:A", "q:01234567:a", "q:01234567:AB"]) assert.equal(decodeCb(bad), null);
  assert.throws(() => encodeCb("nope", "A"));
});

test("question message: escaped, suggested option starred, keyboard has one button per option", () => {
  const [q] = openQuestions(files);
  const m = formatMessage("question", { pid: "demo", project: "Demo <app>", question: q }, "en");
  assert.match(m.text, /Demo &lt;app&gt;/);
  assert.match(m.text, /Which &lt;mail&gt; provider &amp; plan\?/);
  assert.match(m.text, /\u2605 <b>B<\/b>\) SES/);
  assert.ok(m.text.includes("/p/demo/questions") && !m.text.includes("<a "));
  const row = m.keyboard.inline_keyboard.flat();
  assert.deepEqual(row.map((b) => b.text), ["A", "\u2605 B"]);
  assert.ok(row.every((b) => Buffer.byteLength(b.callback_data) <= 64));
  assert.ok(m.text.length < 4096);
});

test("a question without options has no keyboard; messages are in the interface language", () => {
  const q = openQuestions(files)[1];
  assert.equal(formatMessage("question", { pid: "d", project: "D", question: q }, "en").keyboard, null);
  assert.equal(keyboardOf({ options: [], ref: "01234567", suggested: "" }), null);
  const ar = formatMessage("question", { pid: "d", project: "D", question: q }, "ar");
  assert.match(ar.text, /[\u0600-\u06ff]/);
  for (const kind of ["agentDone", "prReady", "ciFailed"]) assert.throws(() => formatMessage(kind, { pid: "d", project: "D" }, "en"), /unknown message kind/, "the bot no longer sends this kind (#104)");
});

test("a public base URL turns the page path into a link", () => {
  const m = formatMessage("question", { pid: "d", project: "D", question: openQuestions(files)[1] }, "en", "https://deck.example/");
  assert.match(m.text, /<a href="https:\/\/deck\.example\/p\/d\/questions">/);
});

test("long text is cut under Telegram's limit", () => {
  const q = { id: "Q1", title: "x".repeat(5000), options: Array.from({ length: 26 }, (_, i) => ({ letter: String.fromCharCode(65 + i), text: "y".repeat(500) })), suggested: "A", ref: "01234567" };
  assert.ok(formatMessage("question", { pid: "d", project: "D", question: q }, "en").text.length <= 4096);
  assert.ok(answeredText("z".repeat(9000), "A", "en").length <= 4096);
});

test("a text update carries his message id (for reactions and replies)", () => {
  const u = { message: { message_id: 31, chat: { id: 42, type: "private" }, text: "hi", reply_to_message: { message_id: 9 } } };
  assert.deepEqual(classifyUpdate(u, 42), { kind: "text", chatId: 42, text: "hi", replyTo: 9, messageId: 31 });
});

test("pairing: code shape, /start parsing, expiry and mismatch", () => {
  const c = newPairCode();
  assert.match(c, /^[a-z2-9]{12}$/);
  assert.equal(startCode(`/start ${c}`), c);
  assert.equal(startCode(`/start@my_bot ${c}`), c);
  assert.equal(startCode("/start"), null);
  assert.equal(startCode("hello"), null);
  const now = 1000;
  assert.equal(pairingOk(c, c, now + 10, now), true);
  assert.equal(pairingOk(c, c, now - 1, now), false);
  assert.equal(pairingOk((c[0] === "x" ? "y" : "x") + c.slice(1), c, now + 10, now), false); // always a different first letter
  assert.equal(pairingOk(c, null, now + 10, now), false);
});

test("classifyUpdate: only a private chat pairs; once paired only that chat counts", () => {
  const priv = (id, text, extra = {}) => ({ message: { chat: { id, type: "private" }, text, ...extra } });
  assert.deepEqual(classifyUpdate(priv(5, "/start abc"), null), { kind: "pair", chatId: 5, code: "abc" });
  assert.equal(classifyUpdate({ message: { chat: { id: -9, type: "group" }, text: "/start abc" } }, null).kind, "ignore");
  assert.equal(classifyUpdate(priv(5, "hi"), null).kind, "ignore");
  assert.equal(classifyUpdate(priv(6, "/start abc"), 5).kind, "ignore");
  assert.equal(classifyUpdate(priv(5, "/start abc"), 5).kind, "text");
  const cb = (chat, from) => ({ callback_query: { id: "1", from: { id: from }, data: "q:01234567:A", message: { message_id: 3, text: "t", chat: { id: chat, type: "private" } } } });
  assert.equal(classifyUpdate(cb(5, 5), 5).kind, "callback");
  assert.equal(classifyUpdate(cb(6, 6), 5).kind, "ignore");
  assert.equal(classifyUpdate(cb(5, 5), null).kind, "ignore");
  assert.equal(classifyUpdate({}, 5).kind, "ignore");
});

test("withAnswer adds the **Answer:** line at the end of that question only", () => {
  const r = withAnswer(FILE, "Q1", "B");
  assert.ok(r.ok);
  assert.match(r.text, /\*\*Suggested:\*\* B[^\n]*\n\n\*\*Answer:\*\* B\n\n## Q2/);
  assert.equal(openQuestions([{ name: "a.md", text: r.text, proto: true }]).map((q) => q.id).join(), "Q3");
  assert.equal(withAnswer(FILE, "Q2", "no").reason, "answered");
  assert.equal(withAnswer(FILE, "Q7", "no").reason, "notfound");
  const last = withAnswer(FILE, "Q3", "my own\nanswer");
  assert.match(last.text, /\*\*Answer:\*\* my own answer\n$/);
  assert.equal(withAnswer("## Q1 \u2014 x\r\nbody\r\n", "Q1", "A").text, "## Q1 \u2014 x\r\nbody\r\n\r\n**Answer:** A\r\n");
});

test("withAnswer fills an empty **Answer:** placeholder instead of adding a second line", () => {
  const src = "## Q1 — Pick one\n\n**Options:**\n- A — x\n- B — y\n\n**Suggested:** A — fine\n\n**Answer:**\n\n## Q2 — Other\n\n**الجواب:**\n";
  const r = withAnswer(src, "Q1", "B");
  assert.equal(r.ok, true);
  assert.equal((r.text.match(/\*\*Answer:\*\*/g) || []).length, 1);
  assert.match(r.text, /\*\*Answer:\*\* B\n\n## Q2/);
  const r2 = withAnswer(src, "Q2", "A");
  assert.match(r2.text, /\*\*الجواب:\*\* A\n$/);
  assert.equal(withAnswer(r.text, "Q1", "A").reason, "answered");
});
