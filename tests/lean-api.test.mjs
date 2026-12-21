// What the pages get from each endpoint (issue #97): only the fields some page reads, and ETag/304 for big answers that rarely change.
// Every field left out here was checked with a grep over src/, plugin/, bin/ and scripts/ (see the PR); these tests pin the shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { etagOf, fresh, sendJsonTagged } from "../server/etag.mjs";
import { wireAgent, wireSnapshot } from "../server/inbox.mjs";
import { boardSummary, wireBoard, wireEvent } from "../server/prs/board.mjs";
import { wireAnswer } from "../server/notify/notify.mjs";
import { wireTree } from "../server/git/graph.mjs";
import { createMachineLive } from "../server/live/machine.mjs";

const agent = {
  id: "a1", session: "s1", name: "Demo", model: "sonnet", type: "general-purpose", parent: null, depth: 1, branch: "feat/x", branchSource: "meta",
  startedAt: 1, bornAt: 1, lastAt: 2, handedBack: false, handbacks: 0, lastHandbackAt: null, workAfterHandback: false, endedTurn: false, step: "s",
  recent: [{ tool: "Read", desc: "a.ts", at: 1, n: 1 }], asking: false, permissionTool: null, commits: 3, state: "run", stopped: null, stoppedAfterHandback: false,
  progress: { done: 1, total: 2, pct: 50, pctExact: 50.5, stepFraction: 0.5, phase: { id: "impl", label: "Implement", index: 2 }, items: [{ text: "one", done: true }], source: "plan", estimate: "plan", held: true },
};

test("project agent on the wire: no session, hand-back bookkeeping, commits, stopped time, step fraction; the page's fields stay", () => {
  const w = wireAgent(agent);
  for (const k of ["session", "handedBack", "lastHandbackAt", "workAfterHandback", "commits", "stopped"]) assert.equal(k in w, false, k);
  for (const k of ["stepFraction", "estimate", "held"]) assert.equal(k in w.progress, false, k);
  for (const k of ["id", "name", "model", "type", "parent", "depth", "branch", "branchSource", "startedAt", "bornAt", "lastAt", "endedTurn", "handbacks", "asking", "permissionTool", "step", "recent", "state", "stoppedAfterHandback"]) assert.ok(k in w, k);
  assert.deepEqual(Object.keys(w.progress).sort(), ["done", "items", "pct", "pctExact", "phase", "source", "total"]);
  assert.equal(agent.session, "s1", "the in-process snapshot (the Telegram bridge) keeps it");
});

test("snapshot on the wire: no folder path, no clock; ?files=1 is only the files and the content languages", () => {
  const s = { inbox: "C:/somewhere/inbox", files: [{ name: "a.md", text: "x", mtime: 1 }], agents: [agent], protocol: { version: 1, languages: ["en", "ar"], map: "m", glossary: [] }, now: 5 };
  const w = wireSnapshot(s);
  assert.equal("inbox" in w, false);
  assert.equal("now" in w, false);
  assert.equal("session" in w.agents[0], false);
  assert.equal(w.protocol.map, "m");
  assert.deepEqual(wireSnapshot(s, true), { files: s.files, protocol: { languages: ["en", "ar"] } });
});

test("PR board on the wire, its summary and its events", () => {
  const pr = { number: 7, title: "t", url: "u", author: "alice", draft: true, head: "h", headRef: "feat/a", base: "main", mergeable: "MERGEABLE", state: "OPEN",
    ask: { at: "x", text: "y" }, talk: { last: null }, review: null, created: "c", updated: "u", pushed: null, size: { add: 1, del: 2, files: 3 }, stale: true,
    ci: { rollup: "SUCCESS", gate: "pass", total: 2, pass: 2, fail: 0, run: 0, queue: 0, skip: 1, failed: [], failedUrls: ["x"], started: "s", finished: "f", checks: [{ n: "build", s: "pass", u: "url", a: "1", z: "2" }] },
    batch: { n: 1, name: "b", track: "t", branch: "x", ahead: 2, current: true }, stage: "review", who: "reviewer", why: "w", conflictFiles: [], children: [], mine: true };
  const b = { at: 1, readAt: 2, mergedReadAt: 3, error: null, me: "alice", tip: null, rl: { cost: 1, remaining: 4000, resetAt: "r" }, measuring: false, prs: [pr], merged: [{ number: 1, title: "m", url: "u", author: "bob", at: "a", by: "carol", sha: "abc" }], perDay: [], holds: {} };
  const w = wireBoard(b);
  for (const k of ["at", "mergedReadAt"]) assert.equal(k in w, false, k);
  assert.deepEqual(w.rl, { remaining: 4000 });
  assert.deepEqual(w.merged[0], { number: 1, title: "m", url: "u", author: "bob", at: "a" });
  const p = w.prs[0];
  for (const k of ["draft", "ask", "talk", "stale"]) assert.equal(k in p, false, k);
  for (const k of ["rollup", "skip", "failedUrls", "finished"]) assert.equal(k in p.ci, false, k);
  assert.deepEqual(p.ci.checks, [{ n: "build", s: "pass", u: "url" }]);
  assert.deepEqual(p.batch, { n: 1, name: "b", track: "t" });
  assert.equal(p.headRef, "feat/a");
  assert.equal(b.prs[0].draft, true, "the board in memory is untouched (Your work reads it)");
  assert.deepEqual(boardSummary(b), { loading: false, error: null, prs: [{ number: 7, url: "u", headRef: "feat/a", who: "reviewer", ci: { pass: 2, fail: 0, run: 0, queue: 0 } }] });
  assert.deepEqual(boardSummary({ loading: true, prs: [] }), { loading: true, prs: [] });
  assert.deepEqual(wireEvent({ t: 1, k: "merged", n: 7, author: "alice", by: "bob" }), { t: 1, k: "merged", n: 7, by: "bob" });
});

test("notify answer on the wire: rows without bookkeeping, state and settings without what no page shows", () => {
  const row = { id: "1", repo: "o/r", projects: ["p"], section: "mentions", event: "commented", self: false, resolved: true, reason: "mention", type: "Issue", number: 1, ref: null, title: "t", url: "u", actor: "a", avatar: null, excerpt: "", review: null, state: null, at: "x", ghUnread: true, unread: true };
  const a = { state: { code: "ok", text: "fine", at: 1, checkedAt: 2, nextAt: 3, resetAt: null, pollSeconds: 60 }, settings: { enabled: true, sections: ["mentions"], pollSeconds: 60, hideSelf: true, browser: false }, repos: ["o/r"], items: [row], archived: [{ ...row, archivedAt: "y" }], counts: { total: 1, unread: 1, sections: { mentions: 1 }, archived: 1 } };
  const w = wireAnswer(a);
  assert.deepEqual(w.state, { code: "ok", at: 1, resetAt: null, pollSeconds: 60 });
  assert.deepEqual(w.settings, { enabled: true, sections: ["mentions"], browser: false });
  assert.deepEqual(w.counts, { unread: 1, archived: 1 });
  for (const k of ["resolved", "ghUnread", "projects"]) { assert.equal(k in w.items[0], false, k); assert.equal(k in w.archived[0], false, k); }
  assert.equal(w.archived[0].archivedAt, "y");
  assert.equal(a.items[0].resolved, true, "the module's own rows are untouched");
});

test("files map on the wire: nodes without their activity fields, no root or window", () => {
  const t = { root: ".", nodes: [{ id: "src", kind: "dir", parent: ".", files: 3, collapsed: true, lastAt: 1, lastAuthor: "a", lastSubject: "s", hot: 0.5, desc: "s", doc: "src/README.md" }], truncated: false, windowDays: 90, version: "v", stale: false, docsPending: true, links: [] };
  assert.deepEqual(wireTree(t), { truncated: false, version: "v", stale: false, docsPending: true, links: [], nodes: [{ id: "src", kind: "dir", parent: ".", files: 3, desc: "s", doc: "src/README.md" }] });
  assert.deepEqual(wireTree({ version: "v", links: [], titles: {}, docs: {} }), { version: "v", links: [], titles: {}, docs: {} }, "the docs layer passes as it is");
});

test("ETag: 304 for the same body, 200 with the body when it changed", () => {
  const out = () => { const r = { status: 0, head: null, body: "", writeHead(s, h) { this.status = s; this.head = h; }, end(b = "") { this.body = b; } }; return r; };
  const body = { a: 1 };
  const r1 = out();
  sendJsonTagged({ headers: {} }, r1, body);
  assert.equal(r1.status, 200);
  assert.equal(r1.head.etag, etagOf(JSON.stringify(body)));
  const r2 = out();
  sendJsonTagged({ headers: { "if-none-match": r1.head.etag } }, r2, body);
  assert.equal(r2.status, 304);
  assert.equal(r2.body, "");
  const r3 = out();
  sendJsonTagged({ headers: { "if-none-match": r1.head.etag } }, r3, { a: 2 });
  assert.equal(r3.status, 200);
  assert.equal(fresh({ headers: { "if-none-match": `"x", ${r1.head.etag.replace("W/", "")}` } }, r1.head.etag), true);
});

test("load samples carry only what moved: the thresholds and the devices once, the lite kernel is only the paged pool", async () => {
  let n = 0;
  const answer = () => ({ ready: true, machines: [{ id: "box", label: "box" }], thresholds: { ram: 90, cpu: 85, disk: 95 }, current: { t: n, cpu: n, ram: 2, ramUsedMB: 1, ramTotalMB: 2, disk: 3 }, history: [[n + 10, 1, 2, 3]], alert: { high: false, reasons: [] }, groups: [{ key: "x", memMB: n }], docker: { ok: true, containers: [] }, kernel: { pagedMB: 900, nonpagedMB: 100, uptimeS: 5, at: 1, procsWsMB: 3 }, features: { note: null }, typical: { e2e: 1, tool: 1 } });
  const hub = createMachineLive({ agents: async () => ({ agents: [], hidden: [], projects: [], windowHours: 48 }), load: answer, everyMs: 1e9 });
  const events = [];
  const res = (box) => ({ destroyed: false, writableEnded: false, write(t) { for (const b of t.split("\n\n").filter(Boolean)) { const d = /data: (.*)/.exec(b)?.[1]; if (/event: m\.load/.test(b)) box.push(JSON.parse(d)); } } });
  const full = [];
  await hub.attach({ headers: {}, socket: {} }, res(events), new URL("http://x/api/events?m=1"));
  await hub.attach({ headers: {}, socket: {} }, res(full), new URL("http://x/api/events?m=1&sub=load"));
  assert.deepEqual(events[0].kernel, { pagedMB: 900 });
  n = 1; hub.onLoad();
  n = 2; hub.onLoad();
  assert.equal("thresholds" in events[2], false);
  assert.equal("machines" in events[2], false);
  assert.ok("current" in events[2]);
  assert.equal("docker" in full[2], false, "docker did not move");
  assert.equal("features" in full[2], false);
  assert.ok("groups" in full[2]);
  assert.deepEqual(full[2].point, [12, 1, 2, 3]);
});
