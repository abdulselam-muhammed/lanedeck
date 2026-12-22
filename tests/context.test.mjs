// The session-context gauge: the transcript parser and its rules (server/context-logic.mjs) and the incremental file reader
// with the observed compaction limits (server/context.mjs). Small synthetic JSONL only: no real transcript content.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Our own config folder before anything reads configPath(): the limits file is written next to it, never in a real one.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ld-context-"));
fs.writeFileSync(path.join(TMP, "config.json"), "{}");
process.env.LANEDECK_CONFIG = path.join(TMP, "config.json");
const L = await import("../server/context-logic.mjs");
const C = await import("../server/context.mjs");
const { checkSettings } = await import("../server/config.mjs");

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
/** An assistant row of the main chain (or a side chain) with a usage block. */
function asst({ id = "msg_1", at = T0, model = "model-a", input = 10, read = 1000, create = 200, h1 = 0, m5 = create, side = false, usage } = {}) {
  return {
    type: "assistant", isSidechain: side, timestamp: iso(at),
    message: { id, model, role: "assistant", content: [{ type: "text", text: "ok" }], usage: usage ?? { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: create, cache_creation: { ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 }, output_tokens: 5 } },
  };
}
const user = (at = T0) => ({ type: "user", isSidechain: false, timestamp: iso(at), message: { role: "user", content: "hello" } });
const compact = ({ at = T0, pre = 900000, post = 40000, trigger = "auto" } = {}) => ({ type: "system", subtype: "compact_boundary", timestamp: iso(at), compactMetadata: { trigger, preTokens: pre, postTokens: post } });
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const scanOf = (rows) => L.feedText(L.newContextScan(), jsonl(rows));
const settings = { enabled: true, levels: { info: 200000, recommend: 350000, warn: 500000 }, criticalPct: 85 };

test("one message.id split over several rows is one response; the last response wins", () => {
  const st = scanOf([
    user(),
    asst({ id: "msg_1", at: T0, read: 1000 }),
    asst({ id: "msg_2", at: T0 + 1000, read: 5000 }),
    // the same response's next content block: no usage numbers of its own here, so the first row's stand
    { ...asst({ id: "msg_2", at: T0 + 1100 }), message: { ...asst({ id: "msg_2" }).message, usage: { output_tokens: 9 } } },
  ]);
  assert.equal(st.last.id, "msg_2");
  assert.equal(st.last.tokens, 10 + 5000 + 200);
  const c = L.contextOf(st, { state: "idle", now: T0 + 2000, settings });
  assert.equal(c.tokens, 5210);
  assert.equal(c.level, "ok");
  assert.equal(c.lastAt, T0 + 1100); // the time of its last row
});

test("side-chain rows (a subagent's own turns) never count", () => {
  const st = scanOf([asst({ id: "m1", read: 250000 }), asst({ id: "side", at: T0 + 5000, read: 900000, side: true })]);
  const c = L.contextOf(st, { state: "idle", now: T0 + 6000, settings });
  assert.equal(c.tokens, 250210);
  assert.equal(c.level, "info");
  assert.equal(c.lastAt, T0);
});

test("synthetic rows (Claude Code's own notes) are skipped", () => {
  const st = scanOf([asst({ id: "m1", read: 1000 }), asst({ id: "m2", at: T0 + 10, model: "<synthetic>", read: 0, create: 0, input: 0 })]);
  assert.equal(st.last.id, "m1");
});

test("compact_boundary: an automatic one gives the limit of the session's model; a manual one does not", () => {
  const seen = [];
  const st = L.feedText(L.newContextScan(), jsonl([asst({ id: "m1", model: "model-a" }), compact({ at: T0 + 10, pre: 967000 }), compact({ at: T0 + 20, pre: 120000, trigger: "manual" }), asst({ id: "m2", at: T0 + 30, read: 60000 })]), (c) => seen.push(c));
  assert.deepEqual(seen, [{ model: "model-a", preTokens: 967000, at: T0 + 10 }]);
  const c = L.contextOf(st, { state: "idle", now: T0 + 40, settings, limitOf: (m) => (m === "model-a" ? { preTokens: 967000, at: T0 + 10 } : null) });
  assert.equal(c.limit, 967000);
  assert.equal(c.pct, Math.round((60210 / 967000) * 1000) / 1000);
  // compacted after the last response: the size is what the compaction left
  const after = scanOf([asst({ id: "m1", read: 800000 }), compact({ at: T0 + 50, pre: 800210, post: 41000 })]);
  assert.equal(L.contextOf(after, { state: "idle", now: T0 + 60, settings }).tokens, 41000);
  // ... and without a postTokens there is no number to show
  const unknown = scanOf([asst({ id: "m1" }), { ...compact({ at: T0 + 50 }), compactMetadata: { trigger: "auto", preTokens: 1000 } }]);
  assert.equal(L.contextOf(unknown, { state: "idle", settings }), null);
});

test("the limit: the session's own automatic compaction first; a limit the session is already past is dropped", () => {
  const other = () => ({ preTokens: 255000, at: T0 });
  // its own compaction (967K) wins over another session's 255K of the same model name
  const own = scanOf([asst({ id: "m1", read: 500000 }), compact({ at: T0 + 10, pre: 967000, post: 40000 }), asst({ id: "m2", at: T0 + 20, read: 300000 })]);
  assert.equal(L.contextOf(own, { state: "idle", now: T0 + 30, settings, limitOf: other }).limit, 967000);
  // no compaction of its own and already past the machine's 255K: no limit, no percentage, token levels only
  const past = scanOf([asst({ id: "m1", read: 528000 })]);
  const c = L.contextOf(past, { state: "idle", now: T0 + 30, settings, limitOf: other });
  assert.equal(c.limit, null);
  assert.equal(c.pct, null);
  assert.notEqual(c.level, "critical");
});

test("the cache TTL: 1 h when the session wrote any 1 h cache tokens, else 5 min", () => {
  assert.equal(L.contextOf(scanOf([asst({ m5: 200, h1: 0 })]), { state: "idle", now: T0, settings }).ttlMs, 300000);
  assert.equal(L.contextOf(scanOf([asst({ id: "a", h1: 300, m5: 0 }), asst({ id: "b", at: T0 + 1, m5: 200, h1: 0 })]), { state: "idle", now: T0, settings }).ttlMs, 3600000);
});

test("a missing field gives null, never a wrong number", () => {
  assert.equal(L.contextOf(L.newContextScan(), { state: "idle", settings }), null); // no response yet
  assert.equal(L.contextOf(scanOf([asst({ usage: { input_tokens: 5, cache_read_input_tokens: 10 } })]), { state: "idle", settings }), null); // no cache_creation_input_tokens
  assert.equal(L.contextOf(scanOf([asst({ usage: { input_tokens: "5", cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } })]), { state: "idle", settings }), null);
  assert.equal(L.contextOf(scanOf([{ ...asst(), timestamp: "not a time" }]), { state: "idle", settings }), null);
  assert.equal(L.contextOf(scanOf([{ ...asst(), message: { ...asst().message, model: undefined } }]), { state: "idle", settings }), null);
  // a broken line is skipped, the rest still reads
  const st = L.feedText(L.newContextScan(), `{"type":"assistant","usage" broken\n${JSON.stringify(asst({ id: "ok" }))}\n`);
  assert.equal(st.last.id, "ok");
  // no limit seen yet: the size and level, no percentage
  const c = L.contextOf(scanOf([asst({ read: 400000 })]), { state: "idle", now: T0, settings });
  assert.equal(c.limit, null);
  assert.equal(c.pct, null);
  assert.equal(c.level, "recommend");
});

test("cold cache: only idle, and only past the TTL plus two minutes", () => {
  const st = scanOf([asst({ read: 300000 })]); // 5 min cache
  const at = (ms, state = "idle") => L.contextOf(st, { state, now: T0 + ms, settings }).coldCache;
  assert.equal(at(5 * 60e3 + 119e3), false);
  assert.equal(at(5 * 60e3 + 121e3), true);
  assert.equal(at(60 * 60e3, "run"), false);
  assert.equal(at(60 * 60e3, "wait"), false);
  const h1 = scanOf([asst({ h1: 100, m5: 0 })]);
  assert.equal(L.contextOf(h1, { state: "idle", now: T0 + 61 * 60e3, settings }).coldCache, false);
  assert.equal(L.contextOf(h1, { state: "idle", now: T0 + 63 * 60e3, settings }).coldCache, true);
});

test("levels: the token levels, and critical at the share of the limit whatever the tokens say", () => {
  assert.equal(L.levelOf(199999, null, settings), "ok");
  assert.equal(L.levelOf(200000, null, settings), "info");
  assert.equal(L.levelOf(350000, null, settings), "recommend");
  assert.equal(L.levelOf(500000, null, settings), "warn");
  assert.equal(L.levelOf(170000, 200000, settings), "critical"); // 85% of a small limit
  assert.equal(L.levelOf(820000, 967000, settings), "warn");
  assert.equal(L.levelOf(822000, 967000, settings), "critical");
  assert.equal(L.levelOf(300000, null, { ...settings, levels: { info: 100000, recommend: 250000, warn: 400000 } }), "recommend");
});

test("alerts: idle only, once per level, the highest level only, a cold note once per idle stretch", () => {
  const s = (tokens, state = "idle", extra = {}) => ({ id: "s1", state, context: { tokens, level: L.levelOf(tokens, 967000, settings), lastAt: T0, coldCache: false, pct: tokens / 967000, ...extra } });
  assert.equal(L.nextAlert(s(400000, "run"), undefined, T0), null); // mid-task: never
  assert.equal(L.nextAlert(s(400000, "wait"), undefined, T0), null);
  assert.deepEqual(L.nextAlert(s(400000), undefined, T0), { level: "recommend" }); // straight to the level it is at
  assert.equal(L.nextAlert(s(400000), { level: "recommend" }, T0), null); // said already
  assert.deepEqual(L.nextAlert(s(900000), { level: "recommend" }, T0), { level: "critical" });
  assert.equal(L.nextAlert(s(100000), undefined, T0), null);
  assert.deepEqual(L.nextAlert(s(400000, "idle", { coldCache: true }), { level: "recommend" }, T0), { cold: true });
  assert.equal(L.nextAlert(s(400000, "idle", { coldCache: true }), { level: "recommend", cold: T0 }, T0), null);
  assert.equal(L.nextAlert(s(100000, "idle", { coldCache: true }), undefined, T0), null); // small: no cold note
  assert.equal(L.nextAlert(s(400000), undefined, T0 + L.ALERT_FRESH_MS + 1), null); // left long ago
});

test("the critical banner: once reached, until dismissed; back after 5% more", () => {
  const s = (pct) => ({ id: "s1", state: "run", context: { level: "critical", pct } });
  assert.equal(L.bannerShows(s(0.86), undefined, null), false); // never reached critical while idle yet
  assert.equal(L.bannerShows(s(0.86), { level: "critical" }, null), true); // stays while it runs again
  assert.equal(L.bannerShows(s(0.88), { level: "critical" }, 0.86), false);
  assert.equal(L.bannerShows(s(0.911), { level: "critical" }, 0.86), true);
  assert.equal(L.bannerShows({ id: "s1", context: { level: "warn", pct: 0.8 } }, { level: "critical" }, null), false);
});

test("short token counts", () => {
  assert.equal(L.shortTokens(412345), "412K");
  assert.equal(L.shortTokens(967000), "967K");
  assert.equal(L.shortTokens(1234567), "1.2M");
  assert.equal(L.shortTokens(950), "950");
});

test("the file reader: one whole pass, then only the appended bytes; a half-written line waits; the limit is kept on disk", async () => {
  C.resetContextCaches();
  const dir = fs.mkdtempSync(path.join(TMP, "proj-"));
  const file = path.join(dir, "11111111-2222-3333-4444-555555555555.jsonl");
  fs.writeFileSync(file, jsonl([user(), asst({ id: "m1", model: "model-b", read: 100000 }), compact({ at: T0 + 5, pre: 969837 }), asst({ id: "m2", at: T0 + 10, model: "model-b", read: 50000 })]));
  let st = fs.statSync(file);
  let scan = await C.scanContext(file, st.size, st.mtimeMs);
  assert.equal(scan.last.id, "m2");
  assert.deepEqual(C.limitOf("model-b"), { preTokens: 969837, at: T0 + 5 });
  // a row being written: not read yet
  const next = JSON.stringify(asst({ id: "m3", at: T0 + 20, model: "model-b", read: 70000 }));
  fs.appendFileSync(file, next.slice(0, 40));
  st = fs.statSync(file);
  scan = await C.scanContext(file, st.size, st.mtimeMs);
  assert.equal(scan.last.id, "m2");
  fs.appendFileSync(file, next.slice(40) + "\n");
  st = fs.statSync(file);
  scan = await C.scanContext(file, st.size, st.mtimeMs);
  assert.equal(scan.last.id, "m3");
  assert.equal(scan.last.tokens, 70210);
  // the limit survives a restart (the file next to the config); an older compaction never replaces a newer one
  const saved = JSON.parse(fs.readFileSync(C.limitsFile(), "utf8"));
  assert.equal(saved.limits["model-b"].preTokens, 969837);
  C.resetContextCaches();
  assert.equal(C.limitOf("model-b").preTokens, 969837);
  assert.equal(C.noteCompact({ model: "model-b", preTokens: 500000, at: T0 }), false);
  assert.equal(C.noteCompact({ model: "model-b", preTokens: 970000, at: T0 + 100 }), true);
  assert.equal(C.limitOf("model-b").preTokens, 970000);
});

test("main sessions of a folder: title, state and context; empty and old ones are left out", async () => {
  C.resetContextCaches();
  const dir = fs.mkdtempSync(path.join(TMP, "sess-"));
  const now = Date.now();
  const a = path.join(dir, "aaaaaaaa-0000-0000-0000-000000000001.jsonl");
  fs.writeFileSync(a, jsonl([{ type: "custom-title", customTitle: "Demo work" }, user(now - 60e3), asst({ id: "m1", at: now - 30e3, read: 400000 }), { type: "assistant", isSidechain: false, timestamp: iso(now - 29e3), message: { id: "m1", model: "model-a", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 10, cache_read_input_tokens: 400000, cache_creation_input_tokens: 200 } } }]));
  const empty = path.join(dir, "aaaaaaaa-0000-0000-0000-000000000002.jsonl");
  fs.writeFileSync(empty, jsonl([{ type: "summary", summary: "x" }]));
  fs.writeFileSync(path.join(dir, "not-a-session.jsonl"), jsonl([user()]));
  const old = path.join(dir, "aaaaaaaa-0000-0000-0000-000000000003.jsonl");
  fs.writeFileSync(old, jsonl([user(), asst()]));
  fs.utimesSync(old, new Date(now - 72 * 3600e3), new Date(now - 72 * 3600e3));
  const list = await C.mainSessions(dir, { windowMs: 48 * 3600e3, now });
  assert.deepEqual(list.map((s) => s.id), ["aaaaaaaa-0000-0000-0000-000000000001"]);
  const s = list[0];
  assert.equal(s.kind, "session");
  assert.equal(s.name, "Demo work");
  assert.equal(s.model, "model-a");
  const c = L.contextOf(s.scan, { state: s.state, now, settings });
  assert.equal(c.tokens, 400210);
  assert.equal(c.level, "recommend");
});

test("main sessions: active by their rows' own time, not the mtime; a session with subagents on the board is always listed", async () => {
  C.resetContextCaches();
  const dir = fs.mkdtempSync(path.join(TMP, "sess-"));
  const now = Date.now();
  const id = (n) => `bbbbbbbb-0000-0000-0000-00000000000${n}`;
  const write = (n, at, mtime, title) => {
    const f = path.join(dir, `${id(n)}.jsonl`);
    fs.writeFileSync(f, jsonl([{ type: "custom-title", customTitle: title }, user(at - 60e3), asst({ id: `m${n}`, at })]));
    fs.utimesSync(f, new Date(mtime), new Date(mtime));
  };
  write(1, now - 21 * 864e5, now - 15e3, "Touched old work"); // weeks-old rows, a fresh mtime (copied or touched)
  write(2, now - 3600e3, now - 3600e3, "Recent work");
  write(3, now - 7 * 864e5, now - 7 * 864e5, "Last week");
  write(4, now - 2 * 3600e3, now - 2 * 3600e3, "Second recent");
  const win = { windowMs: 48 * 3600e3, now };
  assert.deepEqual((await C.mainSessions(dir, win)).map((s) => s.name), ["Recent work", "Second recent"]);
  // the cap ranks by activity: the touched file's newer mtime does not push a recent session out
  assert.deepEqual((await C.mainSessions(dir, { ...win, cap: 1 })).map((s) => s.name), ["Recent work"]);
  // listed past the window and the cap when a subagent of it is on the board; an older one has no scan (no gauge)
  const list = await C.mainSessions(dir, { ...win, cap: 1, include: [id(3), id(1), id(4), "cccccccc-0000-0000-0000-000000000009", "../x"] });
  assert.deepEqual(list.map((s) => s.name), ["Recent work", "Second recent", "Last week", "Touched old work"]);
  const by = Object.fromEntries(list.map((s) => [s.name, s]));
  assert.equal(by["Touched old work"].lastAt, now - 21 * 864e5);
  assert.equal(by["Touched old work"].state, "idle");
  assert.equal(by["Touched old work"].scan, null);
  assert.equal(by["Last week"].scan, null);
  assert.ok(by["Second recent"].scan); // in the window, past the cap: it keeps its gauge
  assert.equal(by["Second recent"].model, "model-a");
});

test("lastRowAt: the newest row time, never past the mtime; null without timed rows", () => {
  assert.equal(C.lastRowAt([{ timestamp: iso(T0) }, { type: "x" }, { timestamp: iso(T0 - 5e3) }]), T0);
  assert.equal(C.lastRowAt([{ timestamp: iso(T0) }], T0 - 1e3), T0 - 1e3);
  assert.equal(C.lastRowAt([{ type: "x" }, { timestamp: "nope" }]), null);
});

test("server alerts: once per level per session, only when it reached a chat, remembered on disk", async () => {
  const file = path.join(TMP, "alerts.json");
  const sent = [];
  let up = false;
  const mk = () => C.createContextAlerts({ file: () => file, now: () => T0, send: async (pid, s, level) => { if (!up) return false; sent.push([pid, s.id, level]); return true; } });
  const sid = "aaaaaaaa-0000-0000-0000-00000000000a";
  const sess = (tokens) => ({ id: sid, project: "demo-app", state: "idle", context: { tokens, level: L.levelOf(tokens, null, settings), lastAt: T0, coldCache: false } });
  let al = mk();
  await al.check([sess(250000)]);
  assert.deepEqual(sent, []); // not paired: nothing said, nothing remembered
  up = true;
  await al.check([sess(250000), { ...sess(400000), id: "bbbbbbbb-0000-0000-0000-00000000000b", project: "other" }]);
  await al.check([sess(260000)]);
  assert.deepEqual(sent, [["demo-app", sid, "info"]]);
  al = mk(); // a restart
  await al.check([sess(260000)]);
  await al.check([sess(520000)]);
  assert.deepEqual(sent, [["demo-app", sid, "info"], ["demo-app", sid, "warn"]]);
});

test("config: the context block has defaults and is validated", () => {
  const d = checkSettings({}).settings.context;
  assert.deepEqual(d, { enabled: true, levels: { info: 200000, recommend: 350000, warn: 500000 }, criticalPct: 85, newSession: "desktop" });
  assert.equal(checkSettings({ context: { levels: { info: 400000 } } }).key, "context.levels");
  assert.equal(checkSettings({ context: { criticalPct: 100 } }).key, "context.criticalPct");
  assert.equal(checkSettings({ context: { levels: { warn: 1.5 } } }).key, "context.levels.warn");
  assert.equal(checkSettings({ context: { enabled: "yes" } }).key, "context.enabled");
  assert.equal(checkSettings({ context: { enabled: false, levels: { info: 100000, recommend: 200000, warn: 300000 }, criticalPct: 90 } }).ok, true);
});

test("the Telegram message of a big session: the size, the limit when critical, the handoff hint, in both languages", async () => {
  const { formatMessage } = await import("../server/telegram/logic.mjs");
  const big = formatMessage("context", { project: "demo-app", pid: "demo-app", name: "Demo <work>", level: "recommend", size: "412K", limit: "" }, "en");
  assert.match(big.text, /Demo &lt;work&gt;/);
  assert.match(big.text, /412K/);
  assert.match(big.text, /\/lanedeck:handoff/);
  assert.equal(big.keyboard, null);
  const crit = formatMessage("context", { project: "demo-app", pid: "demo-app", name: "x", level: "critical", size: "830K", limit: "967K" }, "ar");
  assert.match(crit.text, /830K/);
  assert.match(crit.text, /967K/);
});
