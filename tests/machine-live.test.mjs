// The machine-wide live topics (server/live/machine.mjs): the lean agent list, field patches keyed by id, the min / board levels,
// resume after a reconnect, the load samples, the transcript topic (local-only) and the subscribe call. Also the project channel's
// agent patches (server/inbox.mjs changedFields).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOARD_FIELDS, MIN_FIELDS, createMachineLive, diffAgents, leanAgent, patchFor } from "../server/live/machine.mjs";
import { changedFields } from "../server/inbox.mjs";

const agent = (id, over = {}) => ({
  id, session: "s1", name: "Demo " + id, model: "sonnet", type: "general-purpose", parent: null, depth: 1, branch: "feat/x", branchSource: "meta",
  startedAt: 1000, bornAt: 900, lastAt: 2000, handedBack: false, handbacks: 0, lastHandbackAt: null, workAfterHandback: false, endedTurn: false,
  step: "reading", recent: [{ tool: "Read", desc: "a.ts", at: 1, n: 1 }], asking: false, permissionTool: null, commits: 2, state: "run",
  stopped: null, stoppedAfterHandback: false, progress: { done: 1, total: 3, pct: 40, pctExact: 40.2, stepFraction: 0.2, phase: null, items: [{ text: "one", done: true }], source: "plan" },
  project: "demo-app", dir: "C--demo", ...over,
});

/** A fake SSE response: the events written to it, parsed. */
function fakeRes() {
  const out = [];
  return {
    out,
    destroyed: false,
    writableEnded: false,
    write(t) { for (const block of t.split("\n\n").filter(Boolean)) { const ev = /event: (.*)/.exec(block)?.[1]; const id = /\nid: (.*)/.exec(block)?.[1]; const data = /data: (.*)/.exec(block)?.[1]; out.push({ ev, id, data: data ? JSON.parse(data) : null }); } },
    events(type) { return out.filter((e) => e.ev === type).map((e) => e.data); },
  };
}
const req = (headers = {}) => ({ headers, socket: { remoteAddress: "127.0.0.1" } });
const url = (q = "") => new URL("http://localhost/api/events?m=1" + q);

test("leanAgent: only the list's fields; the heavy detail stays out", () => {
  const a = leanAgent(agent("a1"));
  assert.deepEqual(Object.keys(a).sort(), [...BOARD_FIELDS].sort());
  assert.deepEqual(a.progress, { pct: 40, source: "plan" });
  for (const k of ["recent", "commits", "type", "lastHandbackAt"]) assert.equal(k in a, false, k);
  // the main session a subagent belongs to rides the board list (the table nests it under that session); a session has none
  assert.equal(leanAgent({ ...agent("a3"), session: "s-1" }).session, "s-1");
  assert.equal(leanAgent({ id: "s-1", kind: "session", session: "x" }).session, null);
  const m = leanAgent(agent("a1"), MIN_FIELDS);
  assert.deepEqual(Object.keys(m).sort(), [...MIN_FIELDS].sort());
  assert.equal(leanAgent(agent("a2", { progress: { pct: 0, source: "none" } })).progress, null);
  assert.ok(JSON.stringify(a).length < JSON.stringify(agent("a1")).length * 0.75);
});

test("diffAgents: added whole, changed as only its changed fields, removed by id; an unchanged agent costs nothing", () => {
  const first = diffAgents(new Map(), [agent("a1"), agent("a2")]);
  assert.equal(first.added.length, 2);
  const same = diffAgents(first.next, [agent("a1"), agent("a2")]);
  assert.deepEqual([same.added, same.changed, same.removed], [[], [], []]);
  const d = diffAgents(first.next, [agent("a1", { step: "editing", lastAt: 3000, recent: [] }), agent("a3")]);
  assert.deepEqual(d.changed, [{ id: "a1", step: "editing", lastAt: 3000 }]); // `recent` is not in the list: not a change
  assert.deepEqual(d.added.map((a) => a.id), ["a3"]);
  assert.deepEqual(d.removed, ["a2"]);
  // the min level does not see a step change
  assert.deepEqual(patchFor({ rev: 2, ...d }, "min").changed, [{ id: "a1", lastAt: 3000 }]);
  assert.equal(patchFor({ rev: 3, added: [], changed: [{ id: "a1", step: "x" }], removed: [] }, "min"), null);
});

test("hub: hello, a snapshot, then field patches per level; resume replays only what was missed", async () => {
  let list = [agent("a1"), agent("a2", { state: "done" })];
  const hub = createMachineLive({ agents: async () => ({ agents: list, hidden: [], projects: ["demo-app", "other"], windowHours: 48 }), everyMs: 1e9 });
  const min = fakeRes(), board = fakeRes();
  await hub.attach(req(), min, url());
  await hub.attach(req(), board, url("&sub=agents"));
  assert.equal(min.events("m.hello").length, 1);
  const s0 = min.events("m.agents")[0];
  assert.equal(s0.snapshot, true);
  assert.equal(s0.level, "min");
  assert.deepEqual(Object.keys(s0.agents[0]).sort(), [...MIN_FIELDS].sort());
  assert.equal(board.events("m.agents")[0].level, "board");
  assert.equal(board.events("m.agents")[0].agents[0].step, "reading");

  list = [agent("a1", { step: "testing" }), agent("a2", { state: "done" })];
  await hub.tick();
  assert.equal(min.events("m.agents").length, 1, "a step change is not sent to the min level");
  assert.deepEqual(board.events("m.agents")[1].changed, [{ id: "a1", step: "testing" }]);

  list = [agent("a1", { step: "testing", state: "done", lastAt: 5000 })];
  await hub.tick();
  const p = min.events("m.agents")[1];
  assert.deepEqual(p.changed, [{ id: "a1", state: "done", lastAt: 5000 }]);
  assert.deepEqual(p.removed, ["a2"]);

  // a reconnect that holds rev 1 (the snapshot) gets the two patches, not a snapshot
  const again = fakeRes();
  await hub.attach(req(), again, url(`&sub=agents&since=${hub.epoch}.1`));
  const ev = again.events("m.agents");
  assert.equal(ev.some((e) => e.snapshot), false);
  assert.deepEqual(ev.map((e) => e.rev), [2, 3]);
  // an unknown epoch (the server restarted) gets a snapshot
  const fresh = fakeRes();
  await hub.attach(req({ "last-event-id": "aaaaaaaaaaaa.3" }), fresh, url());
  assert.equal(fresh.events("m.agents")[0].snapshot, true);
});

test("hub: load lite to every page, the full sample with one new point to the Load page", async () => {
  let n = 0;
  const answer = () => ({ ready: true, machine: "local", machines: [], thresholds: { ram: 90, cpu: 85, disk: 95 }, current: { t: n, cpu: 1, ram: 2, ramUsedMB: 1, ramTotalMB: 2, disk: 3 }, history: Array.from({ length: n + 1 }, (_, i) => [i + 10, 1, 2, 3]), alert: { high: false, reasons: [] }, groups: [{ key: "x" }], docker: { containers: [] }, kernel: null, features: {}, typical: {} });
  const hub = createMachineLive({ agents: async () => ({ agents: [], hidden: [], projects: [], windowHours: 48 }), load: answer, everyMs: 1e9 });
  const page = fakeRes(), loadPage = fakeRes();
  await hub.attach(req(), page, url());
  await hub.attach(req(), loadPage, url("&sub=load"));
  assert.equal(page.events("m.load")[0].lite, true);
  assert.equal("history" in page.events("m.load")[0], false);
  assert.equal(loadPage.events("m.load")[0].history.length, 1);
  n = 1;
  hub.onLoad();
  const lite = page.events("m.load")[1];
  assert.equal(lite.lite, true);
  assert.equal("groups" in lite, false);
  const full = loadPage.events("m.load")[1];
  assert.deepEqual(full.point, [11, 1, 2, 3]);
  assert.equal("history" in full, false);
  assert.ok(full.groups);
  // a reconnect of the Load page that holds points up to t=10 gets only the newer ones
  const back = fakeRes();
  await hub.attach(req(), back, url("&sub=load&lt=10"));
  const b = back.events("m.load")[0];
  assert.equal(b.append, true);
  assert.deepEqual(b.history, [[11, 1, 2, 3]]);
});

test("hub: a transcript topic follows the file (local only); the subscribe call; the counters topic", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ld-mlive-"));
  const file = path.join(dir, "agent-a1.jsonl");
  const row = (text) => JSON.stringify({ type: "assistant", timestamp: "2026-11-27T10:00:00.000Z", message: { content: [{ type: "text", text }] } }) + "\n";
  fs.writeFileSync(file, row("one"));
  const off = fs.statSync(file).size;
  let local = true;
  let counters = { projects: [{ id: "demo-app", questions: 1 }], github: { used: 1 } };
  const hub = createMachineLive({ agents: async () => ({ agents: [], hidden: [], projects: [], windowHours: 48 }), machine: () => counters, transcriptFile: async (id) => (id === "a1" ? file : null), isLocal: () => local, everyMs: 1e9, trEveryMs: 20 });
  const page = fakeRes();
  await hub.attach(req(), page, url());
  const conn = page.events("m.hello")[0].conn;
  const sub = async (q) => { const r = { status: 0, writeHead(s) { this.status = s; }, end() {} }; await hub.handleSub(req(), r, new URL(`http://localhost/api/live/sub?${q}`)); return r.status; };
  assert.equal(await sub("c=nope&add=machine"), 404);
  assert.equal(await sub(`c=${conn}&add=machine,tr:a1@${off}`), 204);
  assert.deepEqual(page.events("m.machine")[0], counters);
  fs.appendFileSync(file, row("two"));
  await new Promise((r) => setTimeout(r, 120));
  const tr = page.events("m.tr");
  assert.equal(tr.length, 1);
  assert.equal(tr[0].id, "a1");
  assert.deepEqual(tr[0].steps.map((s) => s.text), ["two"]);
  counters = { ...counters, github: { used: 2 } };
  await hub.tick();
  assert.equal(page.events("m.machine").length, 2);
  await hub.tick();
  assert.equal(page.events("m.machine").length, 2, "unchanged counters are not resent");
  assert.equal(await sub(`c=${conn}&del=tr:a1@0`), 204);
  // a page that is not local never gets a transcript
  local = false;
  const remote = fakeRes();
  await hub.attach(req(), remote, url(`&tr=a1@0`));
  fs.appendFileSync(file, row("three"));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(remote.events("m.tr").length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("project channel: a known agent goes out as only its changed fields; a field that is gone is null", () => {
  assert.deepEqual(changedFields({ id: "a1", step: "a", lastAt: 1, x: 1 }, { id: "a1", step: "b", lastAt: 1 }), { id: "a1", step: "b", x: null });
});

test("hub: the main sessions ride the same list, with their context at every level; a context change is a patch", async () => {
  const ctx = (tokens) => ({ tokens, limit: 967000, pct: Math.round((tokens / 967000) * 1000) / 1000, level: "info", ttlMs: 3600000, lastAt: 1500, coldCache: false, model: "model-a" });
  let sessions = [{ id: "aaaaaaaa-0000-0000-0000-000000000001", kind: "session", name: "Demo work", project: "demo-app", state: "idle", lastAt: 2000, startedAt: 1000, bornAt: 1000, model: "model-a", context: ctx(250000) }];
  const hub = createMachineLive({ agents: async () => ({ agents: [agent("a1")], sessions, hidden: [], projects: ["demo-app"], windowHours: 48 }), everyMs: 1e9 });
  const min = fakeRes();
  await hub.attach(req(), min, url());
  const snap = min.events("m.agents")[0];
  const s = snap.agents.find((x) => x.kind === "session");
  assert.equal(s.context.tokens, 250000);
  assert.equal(snap.agents.find((x) => x.id === "a1").kind, null);
  sessions = [{ ...sessions[0], context: ctx(260000) }];
  await hub.tick();
  assert.deepEqual(min.events("m.agents")[1].changed, [{ id: sessions[0].id, context: ctx(260000) }]);
});
