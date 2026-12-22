// The read-only reader of Claude Desktop's session records (server/desktop-sessions.mjs): what it keeps of a record, where it
// looks, the cache, and the "deleted in Desktop" rule (the records-folder guard, the young-session grace, the seen memory). Against a fake records folder in a temp dir: the real app data is never read here.
//   node --test tests/desktop-sessions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DELETE_GRACE_MS, createDesktopSessions, createOpenedReader, desktopVerdict, findSessionDirs, isArchivedIn, knownBases, linkVerdict, markDesktop, overrideDirs, parseRecord } from "../server/desktop-sessions.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-desktop-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const A = "11111111-2222-4333-8444-555555555555";
const B = "22222222-3333-4444-8555-666666666666";
const C = "33333333-4444-4555-8666-777777777777";
/** A record as Desktop writes it: the few fields lanedeck keeps, among others it must drop. */
const record = (cli, { archived = false, at = null, title = "Demo session" } = {}) => JSON.stringify({
  sessionId: `local_${cli.slice(0, 8)}`, cliSessionId: cli, cwd: "/home/alice/demo-app", isArchived: archived, archiveSetAtMs: at, title,
  lastActivityAt: 1, fromCliTranscript: true, adoptedFromOtherSurface: false, messages: [{ text: "SECRET-CONTENT" }], model: "m",
});
function put(root, cli, opts, { profile = "claude_demo", nested = true } = {}) {
  const d = nested ? path.join(root, profile, "claude-code-sessions", "aaaa", cli) : path.join(root, profile, "claude-code-sessions");
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, `local_${cli.slice(0, 8)}.json`);
  fs.writeFileSync(f, record(cli, opts));
  return f;
}

test("parseRecord keeps cliSessionId, isArchived, archiveSetAtMs and title only; anything else is dropped", () => {
  const r = parseRecord(record(A, { archived: true, at: 1700, title: "  Auth   refactor " }));
  assert.deepEqual(r, { id: A, archived: true, archivedAt: 1700, title: "Auth refactor" });
  assert.deepEqual(Object.keys(r).sort(), ["archived", "archivedAt", "id", "title"]);
  assert.ok(!JSON.stringify(r).includes("SECRET"), "message content never kept");
  assert.equal(parseRecord(record(A)).archived, false);
  assert.equal(parseRecord(record(A)).archivedAt, null, "an archive time only when archived");
  assert.equal(parseRecord(JSON.stringify({ cliSessionId: "not-a-uuid", isArchived: true })), null);
  assert.equal(parseRecord(JSON.stringify({ isArchived: true })), null);
  assert.equal(parseRecord("{broken"), null);
  assert.equal(parseRecord("[1]"), null);
  assert.equal(parseRecord(JSON.stringify({ cliSessionId: A, isArchived: "yes" })).archived, false, "only a real true archives");
  assert.equal(parseRecord(JSON.stringify({ cliSessionId: A, title: "x".repeat(500) })).title.length, 200);
});

test("where it looks: the known roots per OS; the env override replaces them, \"off\" turns it off", () => {
  const w = knownBases({ platform: "win32", env: { LOCALAPPDATA: "L", APPDATA: "R" }, home: "H" });
  assert.ok(w.includes(path.join("L", "Claude-Data")) && w.includes(path.join("R", "Claude")));
  assert.ok(knownBases({ platform: "darwin", env: {}, home: "/Users/alice" }).includes(path.join("/Users/alice", "Library", "Application Support", "Claude")));
  assert.ok(knownBases({ platform: "linux", env: {}, home: "/home/alice" }).includes(path.join("/home/alice", ".config", "Claude")));
  assert.equal(overrideDirs({}), null);
  assert.deepEqual(overrideDirs({ LANEDECK_DESKTOP_SESSIONS: "off" }), []);
  assert.deepEqual(overrideDirs({ LANEDECK_DESKTOP_SESSIONS: ["a", "b"].join(path.delimiter) }), ["a", "b"]);
});

test("missing roots: nothing found, nothing hidden (a no-op)", async () => {
  const r = createDesktopSessions({ bases: () => [path.join(tmp, "nope"), path.join(tmp, "nope2")] });
  const s = await r.read();
  assert.deepEqual([s.found, s.dirs, s.records, s.byId.size], [false, 0, 0, 0]);
  const sessions = [{ id: A }];
  assert.equal(await markDesktop(sessions, { reader: r, entry: () => "claude-desktop", now: 1e12 }), sessions, "the list is returned as it was");
  assert.equal(await createDesktopSessions({ bases: () => [] }).read().then((x) => x.found), false);
});

test("finds the records under profiles and directly, keeps the archived ones, marks the board's sessions", async () => {
  const root = dir();
  put(root, A, { archived: true, at: 5 });
  put(root, B, {}, { profile: "claude_other" });
  // a session folder right under the base, and a file that is not a record
  fs.mkdirSync(path.join(root, "claude-code-sessions", "x", "y"), { recursive: true });
  fs.writeFileSync(path.join(root, "claude-code-sessions", "x", "y", `local_c.json`), record(C, { archived: true }));
  fs.writeFileSync(path.join(root, "claude-code-sessions", "x", "y", "notes.json"), record(B, { archived: true }));
  assert.equal((await findSessionDirs([root])).length, 3);
  const s = await createDesktopSessions({ bases: () => [root] }).read();
  assert.deepEqual([s.found, s.dirs, s.records], [true, 3, 3]);
  assert.equal(isArchivedIn(s, A), true);
  assert.equal(isArchivedIn(s, A.toUpperCase()), true, "ids compare without case");
  assert.equal(isArchivedIn(s, B), false, "notes.json is not a record");
  assert.equal(isArchivedIn(s, C), true);
  assert.equal(isArchivedIn(null, A), false);
  const marked = await markDesktop([{ id: A, name: "a" }, { id: B, name: "b" }], { reader: { read: async () => s }, entry: () => null });
  assert.deepEqual(marked.map((x) => x.desktopArchived ?? null), [true, null]);
  // the override names a claude-code-sessions folder itself
  const only = await createDesktopSessions({ bases: () => [path.join(root, "claude-code-sessions")] }).read();
  assert.deepEqual([only.records, isArchivedIn(only, C)], [1, true]);
});

test("two records of one session: the one written last wins", async () => {
  const root = dir();
  const f1 = put(root, A, { archived: true, at: 1 }, { profile: "p1" });
  const f2 = put(root, A, { archived: false }, { profile: "p2" });
  fs.utimesSync(f1, new Date(1000e3), new Date(1000e3));
  fs.utimesSync(f2, new Date(2000e3), new Date(2000e3));
  assert.equal(isArchivedIn(await createDesktopSessions({ bases: () => [root] }).read(), A), false);
});

test("cache: answered from memory within the TTL; a stale cache is answered at once and refreshed behind it", async () => {
  const root = dir();
  const f = put(root, A, {});
  let clock = 1_000_000;
  let walks = 0;
  const r = createDesktopSessions({ bases: () => { walks++; return [root]; }, ttlMs: 10_000, now: () => clock });
  assert.equal(isArchivedIn(await r.read(), A), false);
  assert.equal(walks, 1);
  fs.writeFileSync(f, record(A, { archived: true, at: 9 }));
  clock += 5_000;
  assert.equal(isArchivedIn(await r.read(), A), false, "fresh: no walk");
  assert.equal(walks, 1);
  clock += 6_000;
  assert.equal(isArchivedIn(await r.read(), A), false, "stale: the old answer at once");
  await r.settled();
  assert.equal(walks, 2);
  assert.equal(isArchivedIn(await r.read(), A), true, "then the new one");
  // a record that went away is forgotten
  fs.rmSync(f);
  clock += 11_000;
  await r.read(); await r.settled();
  assert.equal((await r.read()).found, false);
  r.reset();
  assert.equal((await r.read()).found, false);
});

test("deleted in Desktop: never without a records folder; never for a young session; a lost record or a Desktop transcript", () => {
  const now = 10e9;
  const old = { id: A, bornAt: now - DELETE_GRACE_MS - 1 };
  const snap = (o = {}) => ({ dirs: 1, records: 1, byId: new Map([[C, { archived: false }]]), seen: new Set(), ...o });
  const desktop = () => "claude-desktop";
  // the guard: no records folder found -> no verdict, whatever the transcript or the memory says
  assert.equal(desktopVerdict(old, { snap: snap({ dirs: 0, records: 0, byId: new Map(), seen: new Set([A]) }), entry: desktop, now }), null);
  assert.equal(desktopVerdict(old, { snap: null, entry: desktop, now }), null);
  // the grace: under two minutes old it may only lack its record for now
  assert.equal(desktopVerdict({ id: A, bornAt: now - DELETE_GRACE_MS + 1000 }, { snap: snap({ seen: new Set([A]) }), entry: desktop, now }), null);
  assert.equal(desktopVerdict({ id: A, startedAt: now - 1000 }, { snap: snap(), entry: desktop, now }), null, "startedAt when there is no bornAt");
  // a Desktop transcript with no record, past the grace
  assert.equal(desktopVerdict(old, { snap: snap(), entry: desktop, now }), "deleted");
  assert.equal(desktopVerdict(old, { snap: snap(), entry: () => "cli", now }), null, "a terminal session never had a record");
  assert.equal(desktopVerdict(old, { snap: snap({ records: 0, byId: new Map() }), entry: desktop, now }), null, "a folder with no records at all: nothing to compare with");
  // it had a record, and lost it (whatever the transcript says)
  assert.equal(desktopVerdict(old, { snap: snap({ seen: new Set([A]) }), entry: () => null, now }), "deleted");
  // a record now: archived or nothing
  assert.equal(desktopVerdict(old, { snap: snap({ byId: new Map([[A, { archived: true }]]) }), entry: desktop, now }), "archived");
  assert.equal(desktopVerdict(old, { snap: snap({ byId: new Map([[A, { archived: false }]]) }), entry: desktop, now }), null);
  // the transcript is read only when it can decide
  let reads = 0;
  desktopVerdict({ id: A, bornAt: now }, { snap: snap(), entry: () => (reads++, "claude-desktop"), now });
  desktopVerdict(old, { snap: snap({ seen: new Set([A]) }), entry: () => (reads++, "claude-desktop"), now });
  assert.equal(reads, 0);
});

test("seen memory: ids with a record are remembered on disk; one that loses its record is deleted", async () => {
  const root = dir();
  const seenAt = path.join(tmp, `seen${++n}`, "desktop-seen.json");
  let clock = 50e9;
  const f = put(root, A, {});
  put(root, B, {});
  const r1 = createDesktopSessions({ bases: () => [root], seenFile: () => seenAt, now: () => clock });
  const s1 = await r1.read();
  assert.deepEqual([...s1.seen].sort(), [A, B]);
  const saved = JSON.parse(fs.readFileSync(seenAt, "utf8"));
  assert.deepEqual(Object.keys(saved.seen).sort(), [A, B]);
  assert.ok(!fs.readFileSync(seenAt, "utf8").includes("Demo session"), "only ids and times are kept");
  const before = fs.statSync(seenAt).mtimeMs;
  r1.reset(); await r1.read();
  assert.equal(fs.statSync(seenAt).mtimeMs, before, "written only when an id is new");
  // Desktop deletes A's record; a new reader (a restart) still knows A had one
  fs.rmSync(f);
  clock += 1000;
  const r2 = createDesktopSessions({ bases: () => [root], seenFile: () => seenAt, now: () => clock });
  const s2 = await r2.read();
  assert.equal(desktopVerdict({ id: A, bornAt: 1 }, { snap: s2, entry: () => null, now: clock }), "deleted");
  assert.equal(desktopVerdict({ id: B, bornAt: 1 }, { snap: s2, entry: () => null, now: clock }), null);
  const sessions = [{ id: A, bornAt: 1 }, { id: B, bornAt: 1 }, { id: C, bornAt: 1 }, { id: C.replace("3", "4"), bornAt: clock - 1000 }];
  const marked = await markDesktop(sessions, { reader: r2, now: clock, entry: (s) => (s.id === C ? "cli" : "claude-desktop") });
  assert.deepEqual(marked.map((s) => s.desktopDeleted ?? null), [true, null, null, null], "lost record: deleted; terminal: no; young: no");
  // no seen file (under test, or none configured): kept in memory only
  const mem = createDesktopSessions({ bases: () => [root], seenFile: () => null });
  assert.deepEqual([...(await mem.read()).seen], [B]);
});

test("opened in Desktop by lanedeck: no record past the grace is deleted, even with a `claude -p` transcript never seen with one", async () => {
  const now = 10e9;
  const old = { id: A, bornAt: now - DELETE_GRACE_MS - 1 };
  const snap = { dirs: 1, records: 1, byId: new Map([[C, { archived: false }]]), seen: new Set() };
  const opened = new Set([A]);
  assert.equal(desktopVerdict(old, { snap, entry: () => "sdk-cli", now }), null, "not opened by lanedeck: a terminal session");
  assert.equal(desktopVerdict(old, { snap, entry: () => "sdk-cli", now, opened }), "deleted");
  assert.equal(desktopVerdict({ id: A, bornAt: now - 1000 }, { snap, entry: () => null, now, opened }), null, "the grace still holds");
  assert.equal(desktopVerdict(old, { snap: { ...snap, dirs: 0 }, entry: () => null, now, opened }), null, "never without a records folder");
  assert.equal(desktopVerdict(old, { snap: { ...snap, records: 0, byId: new Map() }, entry: () => null, now, opened }), null, "never with no records at all");
  // the ids come from the link file: "desktop-session" entries only (undone ones too), read again when it changes
  const f = path.join(dir(), "new-sessions.json");
  const write = (launches) => fs.writeFileSync(f, JSON.stringify({ version: 1, launches }));
  write([{ how: "desktop-session", to: A.toUpperCase(), undoneAt: 5 }, { how: "terminal", to: B }, { how: "desktop-unopened", to: C }, { how: "desktop-session", to: "../x" }]);
  const read = createOpenedReader(() => f);
  assert.deepEqual([...read()], [A]);
  write([{ how: "desktop-session", to: B }, { how: "desktop-session", to: A }]);
  fs.utimesSync(f, new Date(5e6), new Date(5e6));
  assert.deepEqual([...read()].sort(), [A, B]);
  assert.deepEqual([...createOpenedReader(() => null)()], []);
  assert.deepEqual([...createOpenedReader(() => path.join(tmp, "none.json"))()], []);
  // the board and the "Continued in" chip agree: the same rule, the board's verdict first
  const marked = await markDesktop([old], { reader: { read: async () => snap }, now, entry: () => "sdk-cli", opened: () => opened });
  assert.equal(marked[0].desktopDeleted, true);
  const link = { to: A, at: old.bornAt, how: "desktop-session" };
  assert.deepEqual(linkVerdict(link, { snap, now }), { archived: false, deleted: true });
  assert.deepEqual(linkVerdict({ ...link, how: "terminal" }, { snap, now }), { archived: false, deleted: false });
  assert.deepEqual(linkVerdict(link, { snap, now, onBoard: marked[0] }), { archived: false, deleted: true });
  assert.deepEqual(linkVerdict({ to: null }, { snap, now }), { archived: false, deleted: false });
});
