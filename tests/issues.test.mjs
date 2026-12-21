// The Issues page: the pure rules (server/issues/logic.mjs) and the route (server/issues/issues.mjs) fed recorded-style GitHub
// answers through an injected `gh`; no live GitHub call is made.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { buildList, cleanBody, failure, linkedPrs, mapComment, mapIssue, mapTimeline, parseList, searchPath, searchQuery, validateCreate } from "../server/issues/logic.mjs";
import { createIssues } from "../server/issues/issues.mjs";

const raw = (o = {}) => ({
  number: 12, title: "Crash on save", state: "open", state_reason: null, user: { login: "alice", type: "User" },
  assignees: [{ login: "bob" }], labels: [{ name: "bug", color: "d73a4a" }, { name: "odd", color: "zz" }], comments: 2,
  created_at: "2026-01-01T10:00:00Z", updated_at: "2026-01-02T10:00:00Z", closed_at: null, milestone: { title: "v1" }, locked: false,
  html_url: "https://github.com/demo/app/issues/12", body: "<!-- template -->\nIt crashes.\r\nSteps", ...o,
});
const q = (s) => new URLSearchParams(s);
const parsed = (s) => { const r = parseList(q(s)); assert.ok(r.ok, JSON.stringify(r)); return r.value; };

test("list questions: defaults, filters and 'me' are parsed; bad input is refused with a code", () => {
  assert.deepEqual(parsed(""), { state: "open", q: "", labels: [], assignee: "", author: "", page: 1 });
  assert.deepEqual(parsed("state=all&label=bug,help%20wanted&assignee=me&author=bob&page=3&q=crash"), { state: "all", q: "crash", labels: ["bug", "help wanted"], assignee: "me", author: "bob", page: 3 });
  assert.equal(parseList(q("state=merged")).error, "bad-state");
  assert.equal(parseList(q("assignee=a b")).error, "bad-user");
  assert.equal(parseList(q("author=x%22y")).error, "bad-user");
  assert.equal(parseList(q("label=a%22b")).error, "bad-label");
  assert.equal(parseList(q("page=0")).error, "bad-page");
  assert.equal(parseList(q("page=35")).error, "bad-page");
  assert.equal(parseList(q("page=x")).error, "bad-page");
});

test("free text cannot leave the repository: qualifier words are dropped", () => {
  const f = parsed("q=" + encodeURIComponent("repo:other/x crash -user:bob in:title  save"));
  assert.equal(f.q, "crash save");
  assert.equal(searchQuery("demo/app", f), "repo:demo/app is:issue is:open crash save");
});

test("search string and path carry the filters; 'me' becomes @me; the other state's count is a one-row page", () => {
  const f = parsed("state=closed&label=bug&assignee=me&author=bob&page=2");
  assert.equal(searchQuery("demo/app", f), 'repo:demo/app is:issue is:closed label:"bug" assignee:@me author:bob');
  const p = searchPath("demo/app", f);
  assert.match(p, /^search\/issues\?q=/);
  assert.match(p, /sort=updated&order=desc&per_page=30&page=2$/);
  assert.equal(searchQuery("demo/app", f, "all"), 'repo:demo/app is:issue label:"bug" assignee:@me author:bob');
  assert.match(searchPath("demo/app", f, { state: "open", page: 1, perPage: 1 }), /is%3Aopen.*per_page=1&page=1$/);
  assert.ok(!searchPath("demo/app", parsed("q=crash")).includes("sort="), "free text sorts by relevance");
});

test("an issue row: labels with colors, assignees, dates, milestone; a bad color falls back; PRs are dropped from a list", () => {
  const i = mapIssue(raw());
  assert.deepEqual(i.labels, [{ name: "bug", color: "d73a4a" }, { name: "odd", color: "888888" }]);
  assert.equal(i.author, "alice"); assert.deepEqual(i.assignees, ["bob"]); assert.equal(i.milestone, "v1"); assert.equal(i.comments, 2);
  assert.equal(i.url, "https://github.com/demo/app/issues/12");
  assert.ok(!("body" in i), "rows carry no body");
  const l = buildList({ total_count: 61, items: [raw(), raw({ number: 13, pull_request: {} })] }, parsed("state=open"), { closed: 4 });
  assert.equal(l.items.length, 1);
  assert.deepEqual(l.counts, { open: 61, closed: 4 });
  assert.equal(l.hasMore, true);
  assert.equal(buildList({ total_count: 30, items: [] }, parsed(""), {}).hasMore, false);
  assert.equal(mapIssue(raw({ state: "closed", state_reason: "not_planned", user: { login: "dependabot[bot]" } })).bot, true);
});

test("bodies lose HTML comments and are capped; comments and timeline events map to plain rows", () => {
  assert.equal(cleanBody(raw().body), "It crashes.\nSteps");
  assert.equal(cleanBody("x".repeat(70000)).length, 60000);
  const c = mapComment({ id: 5, user: { login: "bob" }, created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-03T00:00:00Z", body: "hi <!-- x -->", author_association: "MEMBER", html_url: "u" });
  assert.deepEqual([c.author, c.body, c.edited !== null], ["bob", "hi", true]);
  const events = mapTimeline([
    { event: "commented", body: "ignored" },
    { event: "labeled", actor: { login: "alice" }, created_at: "2026-01-01T00:00:00Z", label: { name: "bug", color: "d73a4a" } },
    { event: "closed", actor: { login: "bob" }, created_at: "2026-01-04T00:00:00Z", state_reason: "not_planned" },
    { event: "renamed", actor: { login: "bob" }, created_at: "2026-01-03T00:00:00Z", rename: { from: "a", to: "b" } },
    { event: "cross-referenced", created_at: "2026-01-05T00:00:00Z", actor: { login: "alice" }, source: { issue: { number: 20, title: "Fix", html_url: "https://github.com/demo/app/pull/20", state: "open", pull_request: {} } } },
    { event: "cross-referenced", source: {} },
  ]);
  assert.deepEqual(events.map((e) => e.type), ["labeled", "closed", "renamed", "cross-referenced"]);
  assert.equal(events[1].reason, "not_planned");
  assert.deepEqual(linkedPrs(events).map((r) => [r.number, r.state, r.pr]), [[20, "open", true]]);
});

test("create validation: title, body and labels, with limits", () => {
  assert.deepEqual(validateCreate({ title: "  Hello\nworld  ", body: "b\r\nc", labels: ["bug", "bug", " ui "] }), { ok: true, value: { title: "Hello world", body: "b\nc", labels: ["bug", "ui"] } });
  assert.deepEqual(validateCreate({ title: "t" }).value, { title: "t", body: "", labels: [] });
  const err = (b) => validateCreate(b).error;
  assert.equal(err(null), "bad-body");
  assert.equal(err([]), "bad-body");
  assert.equal(err({}), "title-required");
  assert.equal(err({ title: "   " }), "title-required");
  assert.equal(err({ title: 5 }), "title-required");
  assert.equal(err({ title: "x".repeat(257) }), "title-long");
  assert.equal(validateCreate({ title: "x".repeat(256) }).ok, true);
  assert.equal(err({ title: "t", body: 7 }), "body-bad");
  assert.equal(err({ title: "t", body: "x".repeat(12001) }), "body-long");
  assert.equal(err({ title: "t", labels: "bug" }), "labels-bad");
  assert.equal(err({ title: "t", labels: Array(11).fill("a").map((x, i) => x + i) }), "labels-bad");
  assert.equal(err({ title: "t", labels: ["x".repeat(51)] }), "labels-bad");
  assert.equal(err({ title: "t", labels: [1] }), "labels-bad");
  assert.equal(err({ title: "t", labels: ["a\nb"] }), "labels-bad");
});

test("failures become codes: auth, scope (read and write), rate limit, missing repo, disabled, network", () => {
  const http = (status, message) => `HTTP/2.0 ${status} X\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ message })}`;
  assert.equal(failure("gh: Bad credentials (HTTP 401)", "").code, "auth");
  assert.equal(failure("To get started with GitHub CLI, please run:  gh auth login", "").code, "auth");
  assert.equal(failure("", http(403, "Resource not accessible by personal access token")).code, "scope");
  assert.equal(failure("", http(403, "API rate limit exceeded")).code, "ratelimit");
  assert.equal(failure("", http(404, "Not Found")).code, "repo");
  assert.equal(failure("", http(404, "Not Found"), true).code, "scope");
  assert.equal(failure("", http(410, "Issues are disabled for this repo"), true).code, "disabled");
  assert.equal(failure("", http(422, "Validation Failed"), true).code, "invalid");
  assert.equal(failure("", http(422, "The listed repository cannot be searched")).code, "repo");
  assert.equal(failure("Error: spawn gh ENOENT", "").code, "nogh");
  assert.equal(failure("dial tcp: lookup api.github.com: no such host / could not resolve host", "").code, "network");
  assert.equal(failure("", http(403, "Resource not accessible")).text, "Resource not accessible");
});

// ---- the route, with a recorded-style gh ----

const head = (status, etag) => `HTTP/2.0 ${status} X\r\nEtag: "${etag}"\r\ncontent-type: application/json\r\n\r\n`;
function rig({ answers = {}, project = { id: "p", repo: "demo/app" } } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const path = args.find((a) => /^(search\/|repos\/)/.test(a));
    const a = typeof answers === "function" ? answers(args, path) : answers[path.split("?")[0] + (path.includes("per_page=1&") ? "#count" : "")];
    if (!a) return { code: 1, out: head(404) + JSON.stringify({ message: "Not Found" }), err: "gh: Not Found (HTTP 404)" };
    return { code: a.code ?? 0, out: a.out ?? head(200, "e") + JSON.stringify(a.body), err: a.err ?? "" };
  };
  const clock = { t: 1e6 };
  const api = createIssues({ projectOf: (id) => (id === "p" ? project : null), gh, now: () => clock.t });
  const call = async (method, url, body, headers = { "content-type": "application/json" }) => {
    const req = new EventEmitter(); req.method = method; req.headers = headers;
    let status = 0, text = "";
    const res = { writeHead: (c) => { status = c; }, end: (s) => { text = s; } };
    const p = api.handle(req, res, new URL(url, "http://x"), "p");
    if (body !== undefined) { await Promise.resolve(); req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body))); req.emit("end"); }
    const handled = await p;
    return { handled, status, json: text ? JSON.parse(text) : null };
  };
  return { call, calls, clock };
}

test("GET list: one search for the page plus one-row searches for the other counts; rows carry no PRs", async () => {
  const r = rig({ answers: (args, path) => (path.includes("per_page=1&") ? { body: { total_count: path.includes("is%3Aclosed") ? 7 : 3, items: [] } } : { body: { total_count: 2, items: [raw(), raw({ number: 14, title: "Other" })] } }) });
  const a = await r.call("GET", "/api/issues?state=open&label=bug");
  assert.equal(a.status, 200);
  assert.deepEqual(a.json.items.map((i) => i.number), [12, 14]);
  assert.deepEqual(a.json.counts, { open: 2, closed: 7 });
  assert.equal(a.json.repo, "demo/app");
  assert.equal(r.calls.length, 2);
  assert.ok(r.calls.every((c) => c[0] === "api" && c.includes("-i")), "argument arrays through gh api");
  assert.ok(decodeURIComponent(r.calls[0].find((x) => x.startsWith("search/"))).includes('repo:demo/app is:issue is:open label:"bug"'));
});

test("an identical question inside the memo window costs no GitHub call; ?refresh=1 asks again", async () => {
  const r = rig({ answers: () => ({ body: { total_count: 0, items: [] } }) });
  await r.call("GET", "/api/issues?state=all");
  const n = r.calls.length;
  r.clock.t += 5e3;
  await r.call("GET", "/api/issues?state=all");
  assert.equal(r.calls.length, n);
  r.clock.t += 30e3;
  await r.call("GET", "/api/issues?state=all");
  assert.equal(r.calls.length, 2 * n, "after the memo window GitHub is asked again");
  await r.call("GET", "/api/issues?state=all&refresh=1");
  assert.equal(r.calls.length, 3 * n, "a forced refresh asks again");
});

test("bad filters are 400 with a code; unknown project 404; no repo is an answer, not a crash; only GET and POST", async () => {
  const r = rig();
  assert.equal((await r.call("GET", "/api/issues?state=zzz")).json.error.code, "bad-state");
  assert.equal((await r.call("GET", "/api/issues?state=zzz")).status, 400);
  assert.equal((await r.call("DELETE", "/api/issues")).status, 405);
  assert.equal(r.calls.length, 0);
  const none = rig({ project: { id: "p", repo: null } });
  const a = await none.call("GET", "/api/issues");
  assert.equal(a.json.error.code, "norepo");
  assert.equal((await r.call("GET", "/api/nothing")).handled, false);
});

test("a GitHub failure comes back as { error: { code } } and is not remembered", async () => {
  let bad = true;
  const r = rig({ answers: () => (bad ? { code: 1, out: head(403) + JSON.stringify({ message: "Resource not accessible by personal access token" }), err: "gh: (HTTP 403)" } : { body: { total_count: 0, items: [] } }) });
  const a = await r.call("GET", "/api/issues");
  assert.equal(a.status, 200);
  assert.equal(a.json.error.code, "scope");
  bad = false;
  assert.equal((await r.call("GET", "/api/issues")).json.error, undefined);
});

test("GET one issue: body, comments page, timeline and linked PRs; a missing issue is 'notfound'", async () => {
  const r = rig({
    answers: (args, path) => {
      const p = path.split("?")[0];
      if (p === "repos/demo/app/issues/12") return { body: raw() };
      if (p === "repos/demo/app/issues/12/comments") return { body: [{ id: 1, user: { login: "bob" }, created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", body: "me too" }] };
      if (p === "repos/demo/app/issues/12/timeline") return { body: [{ event: "cross-referenced", created_at: "2026-01-05T00:00:00Z", actor: { login: "alice" }, source: { issue: { number: 20, title: "Fix", html_url: "u", state: "open", pull_request: {} } } }] };
      return null;
    },
  });
  const a = await r.call("GET", "/api/issues/12");
  assert.equal(a.json.issue.body, "It crashes.\nSteps");
  assert.equal(a.json.comments.items[0].body, "me too");
  assert.equal(a.json.comments.hasMore, false);
  assert.deepEqual(a.json.linked.map((p) => p.number), [20]);
  assert.equal((await r.call("GET", "/api/issues/99")).json.error.code, "notfound");
  assert.equal((await r.call("GET", "/api/issues/12?page=0")).status, 400);
});

test("labels: name, color and description", async () => {
  const r = rig({ answers: () => ({ body: [{ name: "bug", color: "d73a4a", description: "Broken" }, { name: "x", color: "nope" }] }) });
  const a = await r.call("GET", "/api/issues/labels");
  assert.deepEqual(a.json.labels, [{ name: "bug", color: "d73a4a", description: "Broken" }, { name: "x", color: "888888", description: "" }]);
});

test("POST create: validated, JSON only, one gh POST with -f fields; the result is the new issue", async () => {
  const r = rig({ answers: () => ({ out: head(201, "n") + JSON.stringify(raw({ number: 40, title: "New one", body: "Body" })) }) });
  const a = await r.call("POST", "/api/issues", { title: "New one", body: "Body", labels: ["bug"] });
  assert.equal(a.status, 201);
  assert.equal(a.json.issue.number, 40);
  const args = r.calls[0];
  assert.deepEqual(args.slice(0, 5), ["api", "-i", "-X", "POST", "repos/demo/app/issues"]);
  assert.ok(args.includes("title=New one") && args.includes("body=Body") && args.includes("labels[]=bug"));
});

test("POST create: bad bodies never reach GitHub; wrong content type is 415; a double click is held", async () => {
  const r = rig({ answers: () => ({ out: head(201, "n") + JSON.stringify(raw({ number: 41 })) }) });
  assert.equal((await r.call("POST", "/api/issues", { title: "" })).json.error.code, "title-required");
  assert.equal((await r.call("POST", "/api/issues", { title: "x".repeat(300) })).status, 400);
  assert.equal((await r.call("POST", "/api/issues", "{not json")).status, 400);
  assert.equal((await r.call("POST", "/api/issues", { title: "t" }, { "content-type": "text/plain" })).status, 415);
  assert.equal(r.calls.length, 0);
  let t = 5e6;
  const api = createIssues({ projectOf: () => ({ repo: "demo/app" }), gh: async () => ({ code: 0, out: head(201, "n") + JSON.stringify(raw()), err: "" }), now: () => t });
  const post = async () => {
    const req = new EventEmitter(); req.method = "POST"; req.headers = { "content-type": "application/json" };
    let status = 0;
    const p = api.handle(req, { writeHead: (c) => { status = c; }, end: () => {} }, new URL("/api/issues", "http://x"), "p");
    await Promise.resolve(); req.emit("data", Buffer.from('{"title":"t"}')); req.emit("end"); await p;
    return status;
  };
  assert.equal(await post(), 201);
  t += 500;
  assert.equal(await post(), 429);
  t += 5000;
  assert.equal(await post(), 201);
});

test("POST create: a token without write access gives a clear 'scope' error", async () => {
  const r = rig({ answers: () => ({ code: 1, out: head(403) + JSON.stringify({ message: "Resource not accessible by personal access token" }), err: "gh: Resource not accessible (HTTP 403)" }) });
  const a = await r.call("POST", "/api/issues", { title: "t" });
  assert.equal(a.status, 403);
  assert.equal(a.json.error.code, "scope");
  const nf = rig({ answers: () => ({ code: 1, out: head(404) + JSON.stringify({ message: "Not Found" }), err: "gh: Not Found (HTTP 404)" }) });
  assert.equal((await nf.call("POST", "/api/issues", { title: "t" })).json.error.code, "scope");
});
