// "Continued in <name>": undo the old -> new link (kept as history with `undoneAt`), open the new session in Desktop again, and
// the "(archived)" chip when Desktop archived the new session. Against temp files, a fake Desktop reader and a fake start:
// nothing here starts Claude or Claude Desktop.
//   node --test tests/link-undo.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-linkundo-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG = path.join(tmp, "config.json");
fs.writeFileSync(CONFIG, JSON.stringify({ projects: [{ id: "demo-app", name: "demo-app", repoPath: tmp }] }));
process.env.LANEDECK_CONFIG = CONFIG;

const L = await import("../server/session/oneclick-logic.mjs");
const { readLinks, writeLink } = await import("../server/session/oneclick.mjs");
const { createNewSession } = await import("../server/session/newsession.mjs");

const OLD = "11111111-2222-4333-8444-555555555555";
const NEW = "99999999-8888-4777-8666-555555555555";
const NEW2 = "88888888-7777-4666-8555-444444444444";
const OTHER = "77777777-6666-4555-8444-333333333333";

test("undoLink: the latest named continuation gets undoneAt; the chip goes, an older one does not come back", () => {
  let list = [];
  list = L.addLink(list, { at: 1, project: "demo-app", from: OLD, to: NEW2, name: "A (2)", how: "desktop-session" });
  list = L.addLink(list, { at: 2, project: "demo-app", from: OLD, to: NEW, name: "A (3)", how: "desktop-session" });
  list = L.addLink(list, { at: 3, project: "demo-app", from: OTHER, to: null, name: "B", how: "terminal" });
  const r = L.undoLink(list, { project: "demo-app", from: OLD, at: 50 });
  assert.equal(r.undone, true);
  assert.equal(r.list.length, 3, "nothing deleted: history kept");
  assert.equal(r.list[1].undoneAt, 50);
  assert.equal(r.list[0].undoneAt, undefined);
  assert.deepEqual(L.linksOf(r.list, "demo-app").map((l) => l.from), [OTHER]);
  assert.equal(L.undoLink(r.list, { project: "demo-app", from: OLD, at: 60 }).undone, false, "twice: nothing more to undo");
  assert.equal(L.undoLink(list, { project: "other", from: OLD, at: 1 }).undone, false, "another project's link is not touched");
  // a newer continuation after the undo shows again
  const again = L.addLink(r.list, { at: 70, project: "demo-app", from: OLD, to: NEW2, name: "A (4)", how: "desktop-session" });
  assert.equal(L.linksOf(again, "demo-app").find((l) => l.from === OLD).name, "A (4)");
});

function call(svc, method, url, { body, local, csrfOk } = {}) {
  const req = new EventEmitter();
  Object.assign(req, { method, headers: { "content-type": "application/json" }, local, csrfOk });
  const out = { status: 0, body: null };
  const res = { writeHead(s) { out.status = s; }, end(b) { out.body = JSON.parse(b); } };
  const p = svc.handle(req, res, new URL(url, "http://127.0.0.1"), "demo-app");
  setImmediate(() => { if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  return p.then((handled) => ({ handled, ...out }));
}
function service({ startResult = { ok: true }, archived = [], others = [], board = [], now = undefined, linkAt = 1 } = {}) {
  const chainFile = path.join(fs.mkdtempSync(path.join(tmp, "c-")), "new-sessions.json");
  const started = [];
  const svc = createNewSession({
    sessionsOf: async () => board,
    ...(now ? { now: () => now } : {}),
    isLocal: (req) => req.local !== false,
    writeGuard: (req) => (req.csrfOk === false ? [403, "no"] : null),
    projectOf: (pid) => (pid === "demo-app" ? { id: "demo-app", repoPath: tmp } : null),
    start: async (cmd, opts) => { started.push({ cmd, opts }); return typeof startResult === "function" ? startResult(cmd) : startResult; },
    claude: () => ({ cmd: { file: "/opt/claude", pre: [] }, found: true }),
    wt: async () => false,
    platform: () => "linux",
    chain: () => chainFile,
    desktop: { read: async () => {
      const byId = new Map([...archived.map((id) => [id, { archived: true, archivedAt: 1, title: null }]), ...others.map((id) => [id, { archived: false, archivedAt: null, title: null }])]);
      return { found: byId.size > 0, dirs: 1, records: byId.size, byId, seen: new Set(byId.keys()) };
    } },
  });
  writeLink(chainFile, { at: linkAt, project: "demo-app", from: OLD, to: NEW, name: "Auth refactor (2)", mode: "desktop", how: "desktop-session" });
  return { svc, started, chainFile };
}

test("routes: the links say when the new session is archived in Desktop; the chip is never undone by itself", async () => {
  const { svc } = service({ archived: [NEW] });
  const l = await call(svc, "GET", "/api/session/links");
  assert.equal(l.status, 200);
  assert.deepEqual(l.body.links.map((x) => [x.from, x.to, x.archived]), [[OLD, NEW, true]]);
  const plain = await call(service().svc, "GET", "/api/session/links");
  assert.equal(plain.body.links[0].archived, false);
});

test("routes: a new session lanedeck opened in Desktop whose record is gone reads as deleted, like its card on the board", async () => {
  const T = 10e9;
  // Desktop has records (of other sessions) but none of NEW, which lanedeck opened there (how "desktop-session"), never
  // seen with a record, its transcript made by `claude -p` (not "claude-desktop"): deleted once past the 2-minute grace
  const old = await call(service({ others: [OTHER], now: T, linkAt: T - 3 * 60e3 }).svc, "GET", "/api/session/links");
  assert.deepEqual(old.body.links.map((x) => [x.to, x.archived, x.deleted]), [[NEW, false, true]]);
  const young = await call(service({ others: [OTHER], now: T, linkAt: T - 30e3 }).svc, "GET", "/api/session/links");
  assert.equal(young.body.links[0].deleted, false, "inside the grace: Desktop may not have written its record yet");
  const noRecords = await call(service({ now: T, linkAt: T - 3 * 60e3 }).svc, "GET", "/api/session/links");
  assert.equal(noRecords.body.links[0].deleted, false, "no records at all: nothing to compare with");
  const hasRecord = await call(service({ others: [OTHER, NEW], now: T, linkAt: T - 3 * 60e3 }).svc, "GET", "/api/session/links");
  assert.equal(hasRecord.body.links[0].deleted, false);
  // on the board: the card's own verdict, so the chip and the card never disagree
  const onBoard = await call(service({ others: [OTHER], now: T, linkAt: T - 3 * 60e3, board: [{ id: NEW, desktopDeleted: false }] }).svc, "GET", "/api/session/links");
  assert.equal(onBoard.body.links[0].deleted, false);
  const onBoard2 = await call(service({ others: [OTHER, NEW], now: T, board: [{ id: NEW, desktopDeleted: true }] }).svc, "GET", "/api/session/links");
  assert.equal(onBoard2.body.links[0].deleted, true);
});

test("routes: undo goes through the write guard, keeps the entry with undoneAt, and the link list drops it", async () => {
  const { svc, chainFile } = service({ archived: [NEW] });
  assert.equal((await call(svc, "POST", "/api/session/links/undo", { body: { from: OLD }, csrfOk: false })).status, 403);
  assert.equal((await call(svc, "GET", "/api/session/links/undo")).status, 405);
  assert.equal((await call(svc, "POST", "/api/session/links/undo", { body: { from: "../x" } })).status, 400);
  assert.equal((await call(svc, "POST", "/api/session/links/undo", { body: { from: OTHER } })).status, 404);
  const u = await call(svc, "POST", "/api/session/links/undo", { body: { from: OLD } });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual(u.body.links, []);
  const file = readLinks(chainFile);
  assert.equal(file.length, 1);
  assert.ok(file[0].undoneAt > 0, "kept as history");
  assert.deepEqual((await call(svc, "GET", "/api/session/links")).body.links, []);
  assert.equal((await call(svc, "POST", "/api/session/links/undo", { body: { from: OLD } })).status, 404, "once only");
});

test("routes: open runs `claude --desktop --resume <new>` (only that); Desktop missing and an undone link are said so", async () => {
  const { svc, started } = service();
  assert.equal((await call(svc, "POST", "/api/session/links/open", { body: { from: OLD }, csrfOk: false })).status, 403);
  const o = await call(svc, "POST", "/api/session/links/open", { body: { from: OLD } });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.to, NEW);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].cmd.args.slice(-3), ["--desktop", "--resume", NEW]);
  assert.equal(started[0].cmd.cwd, tmp);
  // exit 1 with nothing said: Desktop may already have it open
  const quiet = service({ startResult: { ok: false, error: "exited", detail: "" } });
  assert.deepEqual((await call(quiet.svc, "POST", "/api/session/links/open", { body: { from: OLD } })).body, { ok: true, to: NEW, maybeOpen: true });
  const none = service({ startResult: { ok: false, error: "exited", detail: "Claude Desktop is not installed" } });
  const n = await call(none.svc, "POST", "/api/session/links/open", { body: { from: OLD } });
  assert.deepEqual([n.status, n.body.error], [502, "no_desktop"]);
  await call(svc, "POST", "/api/session/links/undo", { body: { from: OLD } });
  assert.equal((await call(svc, "POST", "/api/session/links/open", { body: { from: OLD } })).body.error, "nothing_to_open");
});
