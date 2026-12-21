// The Projects page: the pure rules (server/projects/logic.mjs) and the route (server/projects/projects.mjs) fed recorded-style GraphQL
// answers through an injected `gh`. No live GitHub call is made and nothing is left running.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { M_ADD, M_CREATE, M_DRAFT, M_LINK, M_MOVE, Q_LIST, Q_NODE, Q_PROJECT, Q_SEARCH, buildList, buildProject, candidateQuery, cleanQuery, failure, gqlArgs, isId, mapItem, validateAdd, validateCreate, validateMove } from "../server/projects/logic.mjs";
import { createProjects } from "../server/projects/projects.mjs";

const P = (id, o = {}) => ({ id, number: 1, title: `Board ${id}`, shortDescription: "d", closed: false, url: `https://github.com/orgs/demo/projects/1`, updatedAt: "2026-01-01T00:00:00Z", items: { totalCount: 3 }, ...o });
const LIST = { repository: { id: "R_repo1", nameWithOwner: "demo/app", projectsV2: { nodes: [P("PVT_a"), P("PVT_b", { closed: true })] }, owner: { __typename: "Organization", id: "O_org1", login: "demo", projectsV2: { nodes: [P("PVT_a"), P("PVT_c")] } } } };
const FIELDS = { nodes: [
  { __typename: "ProjectV2Field", id: "F_title", name: "Title", dataType: "TITLE" },
  { __typename: "ProjectV2SingleSelectField", id: "F_status", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "o1", name: "Todo", color: "GREEN", description: "not started" }, { id: "o2", name: "Done", color: "PURPLE", description: "" }, { id: "o3", name: "Odd", color: "TEAL", description: "" }] },
] };
const sel = (field, optionId, name) => ({ __typename: "ProjectV2ItemFieldSingleSelectValue", optionId, name, field: { id: field, name: "Status" } });
const ISSUE = { id: "PVTI_1", type: "ISSUE", content: { __typename: "Issue", number: 12, title: "Crash on save", state: "OPEN", url: "https://github.com/demo/app/issues/12", repository: { nameWithOwner: "demo/app" }, assignees: { nodes: [{ login: "bob", avatarUrl: "https://avatars.example/bob" }] }, labels: { nodes: [{ name: "bug", color: "d73a4a" }, { name: "x", color: "zz" }] }, closedByPullRequestsReferences: { nodes: [{ number: 20, url: "https://github.com/demo/app/pull/20", state: "MERGED" }] } }, fieldValues: { nodes: [sel("F_status", "o1", "Todo"), { __typename: "ProjectV2ItemFieldTextValue", text: "hello", field: { id: "F_note", name: "Note" } }, { __typename: "Unknown" }] } };
const DRAFT = { id: "PVTI_2", type: "DRAFT_ISSUE", content: { __typename: "DraftIssue", title: "Idea", assignees: { nodes: [] } }, fieldValues: { nodes: [] } };
const PR = { id: "PVTI_3", type: "PULL_REQUEST", content: { __typename: "PullRequest", number: 20, title: "Fix", state: "OPEN", isDraft: true, url: "u", repository: { nameWithOwner: "demo/app" }, assignees: { nodes: [] }, labels: { nodes: [] } }, fieldValues: { nodes: [sel("F_status", "o2", "Done")] } };
const NODE = (items, more = false, after = "c1") => ({ node: { ...P("PVT_a"), fields: FIELDS, items: { totalCount: 3, pageInfo: { hasNextPage: more, endCursor: after }, nodes: items } } });
const q = (args) => args[args.indexOf("-f") + 1].replace(/^query=/, "");
const vars = (args) => { const v = {}; for (let i = 0; i < args.length; i++) if ((args[i] === "-f" || args[i] === "-F") && !args[i + 1].startsWith("query=")) { const [k, ...r] = args[i + 1].split("="); v[k] = r.join("="); } return v; };

test("ids: only letters, digits, underscore and dash", () => {
  assert.ok(isId("PVT_kwDOABC-12"));
  for (const bad of ["", "a b", "a;b", 'a"b', "a/b", "a".repeat(101), 5, null, "é"]) assert.equal(isId(bad), false, String(bad));
});

test("graphql args: the query is one -f, every variable its own -f/-F, user text never inside the query", () => {
  const a = gqlArgs(M_DRAFT, { project: "PVT_a", title: 'x") { evil }' });
  assert.deepEqual(a.slice(0, 3), ["api", "graphql", "-f"]);
  assert.ok(!q(a).includes("evil"));
  assert.ok(a.includes('title=x") { evil }'));
  assert.deepEqual(gqlArgs(Q_NODE, { o: "a", n: "b" }, { num: 7 }).slice(-2), ["-F", "num=7"]);
  for (const text of [Q_LIST, Q_PROJECT, Q_SEARCH, Q_NODE, M_CREATE, M_LINK, M_MOVE, M_ADD, M_DRAFT]) assert.ok(!/delete/i.test(text), "no deletes");
});

test("list: linked projects first (flagged), then the owner's others, no duplicates; owner facts for the writes", () => {
  const b = buildList(LIST);
  assert.deepEqual(b.projects.map((p) => [p.id, p.linked]), [["PVT_a", true], ["PVT_b", true], ["PVT_c", false]]);
  assert.equal(b.projects[1].closed, true);
  assert.equal(b.projects[0].items, 3);
  assert.deepEqual(b.meta, { repoId: "R_repo1", ownerId: "O_org1", ownerType: "Organization", ownerLogin: "demo" });
  assert.equal(buildList({ repository: null }), null);
});

test("a board: fields with option colors, cards of every type with their people, labels, linked PRs and values", () => {
  const b = buildProject(NODE([]).node, [ISSUE, DRAFT, PR], false);
  assert.deepEqual(b.fields.map((f) => f.name), ["Title", "Status"]);
  assert.deepEqual(b.fields[1].options.map((o) => o.color), ["GREEN", "PURPLE", "GRAY"], "an unknown color falls back");
  const [i, d, p] = b.items;
  assert.deepEqual([i.type, i.number, i.state, i.repo], ["ISSUE", 12, "open", "demo/app"]);
  assert.deepEqual(i.assignees, [{ login: "bob", avatar: "https://avatars.example/bob" }]);
  assert.equal(mapItem({ ...ISSUE, content: { ...ISSUE.content, assignees: { nodes: [{ login: "eve", avatarUrl: "javascript:alert(1)" }] } } }).assignees[0].avatar, null, "an avatar must be https");
  assert.deepEqual(i.labels, [{ name: "bug", color: "d73a4a" }, { name: "x", color: "888888" }]);
  assert.deepEqual(i.linked, [{ number: 20, url: "https://github.com/demo/app/pull/20", state: "merged" }]);
  assert.deepEqual(i.values.F_status, { kind: "select", text: "Todo", optionId: "o1" });
  assert.equal(i.values.F_note.text, "hello");
  assert.deepEqual([d.type, d.state, d.number], ["DRAFT_ISSUE", "draft", null]);
  assert.equal(p.state, "draft", "a draft PR is shown as a draft");
  assert.equal(mapItem({ id: "x", type: "WEIRD", content: null, fieldValues: null }).type, "REDACTED");
});

test("failures: scope (with the fix), not found, rate limit, auth, network, missing gh", () => {
  const gql = (type, message) => JSON.stringify({ errors: [{ type, message }] });
  const s = failure("gh: Your token has not been granted the required scopes", gql("INSUFFICIENT_SCOPES", "The 'projectsV2' field requires one of the following scopes: ['read:project']"));
  assert.deepEqual([s.code, s.fix], ["scope", "gh auth refresh -s project,read:project"]);
  assert.equal(failure("error: your authentication token is missing required scopes [read:project]", "").code, "scope");
  assert.equal(failure("", gql("NOT_FOUND", "Could not resolve to a Repository with the name 'x/y'.")).code, "notfound");
  assert.equal(failure("", gql("RATE_LIMIT", "API rate limit exceeded")).code, "ratelimit");
  assert.equal(failure("gh: Bad credentials (HTTP 401)", "").code, "auth");
  assert.equal(failure("dial tcp: lookup api.github.com: no such host", "").code, "network");
  assert.equal(failure("Error: spawn gh ENOENT", "").code, "nogh");
  assert.equal(failure("", gql("FORBIDDEN", "Resource not accessible by personal access token")).code, "forbidden");
  assert.equal(failure("", gql("UNPROCESSABLE", "Title can't be blank")).code, "invalid");
  assert.equal(failure("boom", "").code, "failed");
  assert.equal(failure("", gql("NOT_FOUND", "nope")).fix, undefined);
});

test("write validation: titles, ids, numbers", () => {
  assert.deepEqual(validateCreate({ title: "  Roadmap " }), { ok: true, value: { title: "Roadmap" } });
  assert.equal(validateCreate({ title: "  " }).error, "title-required");
  assert.equal(validateCreate({ title: "x".repeat(257) }).error, "title-too-long");
  assert.equal(validateCreate({ title: "a\u0000b" }).error, "bad-title");
  assert.equal(validateCreate(null).error, "bad-body");
  assert.equal(validateMove({ itemId: "PVTI_1", fieldId: "F_1", optionId: "o1" }).ok, true);
  assert.equal(validateMove({ itemId: "PVTI_1", fieldId: "F 1", optionId: "o1" }).error, "bad-id");
  assert.equal(validateMove({ itemId: "PVTI_1", fieldId: "F_1" }).error, "bad-id");
  assert.deepEqual(validateAdd({ number: 12 }), { ok: true, value: { number: 12 } });
  assert.equal(validateAdd({ number: "12" }).error, "bad-number");
  assert.equal(validateAdd({ number: -1 }).error, "bad-number");
  assert.deepEqual(validateAdd({ title: "Idea" }), { ok: true, value: { title: "Idea" } });
});

test("candidate search stays in the repo: qualifier words are dropped", () => {
  assert.equal(cleanQuery("repo:other/x crash -user:bob  save"), "crash save");
  assert.equal(candidateQuery("demo/app", "org:evil crash"), "repo:demo/app is:open crash");
});

// ---- the route, with a recorded-style gh ----

/** `handlers`: mutation/query name -> data (or { code, out, err } to fail). Every call is recorded. */
function rig({ handlers = {}, project = { id: "p", repo: "demo/app" }, local = true, guard = null } = {}) {
  const calls = [];
  const known = { [Q_LIST]: "list", [Q_PROJECT]: "project", [Q_SEARCH]: "search", [Q_NODE]: "node", [M_CREATE]: "create", [M_LINK]: "link", [M_MOVE]: "move", [M_ADD]: "add", [M_DRAFT]: "draft" };
  const gh = async (args) => {
    calls.push(args);
    const name = known[q(args)];
    const h = typeof handlers[name] === "function" ? handlers[name](args) : handlers[name];
    if (!h) return { code: 1, out: JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] }), err: "gh: Could not resolve" };
    if (h.code !== undefined) return { code: h.code, out: h.out ?? "", err: h.err ?? "" };
    return { code: 0, out: JSON.stringify({ data: h }), err: "" };
  };
  const clock = { t: 1e6 };
  const api = createProjects({ projectOf: (id) => (id === "p" ? project : null), gh, now: () => clock.t, isLocal: () => local, writeGuard: () => guard });
  const call = async (method, url, body, headers = { "content-type": "application/json" }) => {
    const req = new EventEmitter(); req.method = method; req.headers = headers;
    let status = 0, text = "";
    const res = { writeHead: (c) => { status = c; }, end: (s) => { text = s; } };
    const pr = api.handle(req, res, new URL(url, "http://x"), "p");
    if (body !== undefined) { await Promise.resolve(); req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body))); req.emit("end"); }
    const handled = await pr;
    return { handled, status, json: text ? JSON.parse(text) : null };
  };
  const names = () => calls.map((a) => known[q(a)]);
  return { call, calls, clock, names };
}
const HANDLERS = () => ({ list: LIST, project: NODE([ISSUE, DRAFT, PR]) });

test("GET list: one GraphQL call by argument array; the answer has linked and other projects", async () => {
  const r = rig({ handlers: HANDLERS() });
  const a = await r.call("GET", "/api/projects");
  assert.equal(a.status, 200);
  assert.deepEqual(a.json.projects.map((p) => p.id), ["PVT_a", "PVT_b", "PVT_c"]);
  assert.deepEqual(a.json.owner, { login: "demo", type: "Organization" });
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0].slice(0, 3), ["api", "graphql", "-f"]);
  assert.deepEqual(vars(r.calls[0]), { o: "demo", n: "app" });
});

test("GET one project: fields, cards; reads are remembered 30 s, ?refresh=1 asks again (rate limited)", async () => {
  const r = rig({ handlers: HANDLERS() });
  const a = await r.call("GET", "/api/projects/PVT_a");
  assert.equal(a.status, 200);
  assert.equal(a.json.items.length, 3);
  assert.equal(a.json.fields[1].options[0].name, "Todo");
  assert.equal(a.json.truncated, false);
  assert.deepEqual(r.names(), ["list", "project"], "the list is read once to know the project belongs here");
  await r.call("GET", "/api/projects/PVT_a");
  assert.equal(r.calls.length, 2, "memory");
  r.clock.t += 31e3;
  await r.call("GET", "/api/projects/PVT_a");
  assert.equal(r.calls.length, 4);
  r.clock.t += 5e3;
  await r.call("GET", "/api/projects/PVT_a?refresh=1");
  assert.equal(r.calls.length, 5);
  r.clock.t += 1e3;
  await r.call("GET", "/api/projects/PVT_a?refresh=1");
  assert.equal(r.calls.length, 5, "a forced read at most every few seconds");
});

test("GET one project: pages of items are followed up to the cap and flagged as truncated", async () => {
  let n = 0;
  const page = () => { n++; return NODE([{ ...ISSUE, id: `PVTI_${n}` }], true, `c${n}`); };
  const r = rig({ handlers: { list: LIST, project: page } });
  const a = await r.call("GET", "/api/projects/PVT_a");
  assert.equal(n, 5, "five pages of 100 make the cap of 500");
  assert.equal(a.json.truncated, true);
  assert.equal(a.json.items.length, 5);
  assert.equal(vars(r.calls[2]).after, "c1");
});

test("GET a project that is not this repo's or the owner's is not found, and costs no project read", async () => {
  const r = rig({ handlers: HANDLERS() });
  const a = await r.call("GET", "/api/projects/PVT_other");
  assert.equal(a.json.error.code, "notfound");
  assert.deepEqual(r.names(), ["list"]);
});

test("error mapping on reads: missing scope gives the exact command; not found; rate limit", async () => {
  const scope = { code: 1, out: JSON.stringify({ errors: [{ type: "INSUFFICIENT_SCOPES", message: "requires one of the following scopes: ['read:project']" }] }), err: "gh: Your token has not been granted the required scopes" };
  let r = rig({ handlers: { list: scope } });
  let a = await r.call("GET", "/api/projects");
  assert.deepEqual([a.json.error.code, a.json.error.fix], ["scope", "gh auth refresh -s project,read:project"]);
  r = rig({ handlers: { list: { repository: null } } });
  assert.equal((await r.call("GET", "/api/projects")).json.error.code, "notfound");
  r = rig({ handlers: { list: { code: 1, out: JSON.stringify({ errors: [{ type: "RATE_LIMIT", message: "API rate limit exceeded" }] }), err: "" } } });
  assert.equal((await r.call("GET", "/api/projects")).json.error.code, "ratelimit");
  r = rig({ project: { id: "p", repo: "" } });
  a = await r.call("GET", "/api/projects");
  assert.equal(a.json.error.code, "norepo");
  assert.equal(r.calls.length, 0);
});

test("search: only open items of this repo, the text is a variable", async () => {
  const r = rig({ handlers: { search: { search: { nodes: [{ __typename: "Issue", id: "I_1", number: 5, title: "A", state: "OPEN" }, { __typename: "PullRequest", id: "P_1", number: 6, title: "B", state: "OPEN" }, { __typename: "Repository" }] } } } });
  const a = await r.call("GET", "/api/projects/search?q=" + encodeURIComponent("repo:evil/x crash"));
  assert.deepEqual(a.json.items.map((i) => [i.number, i.isPr]), [[5, false], [6, true]]);
  assert.equal(vars(r.calls[0]).q, "repo:demo/app is:open crash");
});

// ---- writes ----

const MOVE = { itemId: "PVTI_1", fieldId: "F_status", optionId: "o2" };
const OK = { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_1" } } };

test("write guard: not local, no CSRF, wrong content type, bad JSON are all refused before any GitHub call", async () => {
  let r = rig({ handlers: { ...HANDLERS(), move: OK }, local: false });
  assert.equal((await r.call("POST", "/api/projects/PVT_a/move", MOVE)).status, 403);
  assert.equal(r.calls.length, 0);
  r = rig({ handlers: { ...HANDLERS(), move: OK }, guard: [403, "bad csrf"] });
  const g = await r.call("POST", "/api/projects/PVT_a/move", MOVE);
  assert.deepEqual([g.status, g.json.error.code], [403, "not-allowed"]);
  assert.equal(r.calls.length, 0);
  r = rig({ handlers: { ...HANDLERS(), move: OK } });
  assert.equal((await r.call("POST", "/api/projects/PVT_a/move", MOVE, { "content-type": "text/plain" })).status, 415);
  assert.equal((await r.call("POST", "/api/projects/PVT_a/move", "{nope")).status, 400);
  assert.equal(r.calls.length, 0);
  assert.equal((await r.call("PUT", "/api/projects/PVT_a/move", MOVE)).status, 405);
  assert.equal((await r.call("DELETE", "/api/projects/PVT_a")).status, 405);
});

test("move: one mutation with the ids as variables; bad ids are refused; the cache is dropped after it", async () => {
  const r = rig({ handlers: { ...HANDLERS(), move: OK } });
  await r.call("GET", "/api/projects/PVT_a");
  const before = r.calls.length;
  const bad = await r.call("POST", "/api/projects/PVT_a/move", { ...MOVE, itemId: "x y" });
  assert.deepEqual([bad.status, bad.json.error.code], [400, "bad-id"]);
  assert.equal(r.calls.length, before);
  const a = await r.call("POST", "/api/projects/PVT_a/move", MOVE);
  assert.equal(a.status, 200);
  assert.deepEqual(r.names().slice(before), ["move"], "exactly one mutation");
  assert.deepEqual(vars(r.calls[before]), { project: "PVT_a", item: "PVTI_1", field: "F_status", option: "o2" });
  await r.call("GET", "/api/projects/PVT_a");
  assert.equal(r.names().slice(before + 1).join(), "project", "the board is read again after a write (the list stays remembered)");
  const other = await r.call("POST", "/api/projects/PVT_zzz/move", MOVE);
  assert.equal(other.status, 404, "a project outside this repo and owner is never written");
});

test("a failed move answers with the mapped error and the GitHub text", async () => {
  const r = rig({ handlers: { ...HANDLERS(), move: { code: 1, out: JSON.stringify({ errors: [{ type: "INSUFFICIENT_SCOPES", message: "needs project" }] }), err: "" } } });
  const a = await r.call("POST", "/api/projects/PVT_a/move", MOVE);
  assert.deepEqual([a.status, a.json.error.code, a.json.error.fix], [403, "scope", "gh auth refresh -s project,read:project"]);
});

test("add an issue: the node id is looked up inside THIS repo, then one mutation; another repo's item cannot be added", async () => {
  const r = rig({ handlers: { ...HANDLERS(), node: { repository: { issueOrPullRequest: { __typename: "Issue", id: "I_node1" } } }, add: { addProjectV2ItemById: { item: { id: "PVTI_new" } } } } });
  const a = await r.call("POST", "/api/projects/PVT_a/items", { number: 12 });
  assert.deepEqual([a.status, a.json.itemId], [201, "PVTI_new"]);
  const lookup = r.calls.find((c) => q(c) === Q_NODE);
  assert.deepEqual(vars(lookup), { o: "demo", n: "app", num: "12" });
  assert.equal(r.calls.filter((c) => q(c) === M_ADD).length, 1);
  assert.deepEqual(vars(r.calls.find((c) => q(c) === M_ADD)), { project: "PVT_a", content: "I_node1" });
  // an issue that is not in this repo: the lookup finds nothing and no mutation is sent
  const none = rig({ handlers: { ...HANDLERS(), node: { repository: { issueOrPullRequest: null } }, add: { addProjectV2ItemById: { item: { id: "x" } } } } });
  const b = await none.call("POST", "/api/projects/PVT_a/items", { number: 99 });
  assert.deepEqual([b.status, b.json.error.code], [404, "notfound"]);
  assert.ok(!none.names().includes("add"));
  // a body that tries to name a node id or another repo is not a valid request at all
  assert.equal((await none.call("POST", "/api/projects/PVT_a/items", { contentId: "I_other", repo: "evil/x" })).status, 400);
  assert.equal((await none.call("POST", "/api/projects/PVT_a/items", { number: "12" })).status, 400);
});

test("add a draft: one mutation with the title as a variable", async () => {
  const r = rig({ handlers: { ...HANDLERS(), draft: { addProjectV2DraftIssue: { projectItem: { id: "PVTI_d" } } } } });
  const a = await r.call("POST", "/api/projects/PVT_a/items", { title: 'Idea") { evil }' });
  assert.deepEqual([a.status, a.json.itemId], [201, "PVTI_d"]);
  const m = r.calls.find((c) => q(c) === M_DRAFT);
  assert.equal(vars(m).title, 'Idea") { evil }');
  assert.equal((await r.call("POST", "/api/projects/PVT_a/items", { title: "" })).status, 400);
});

test("new project: createProjectV2 for the owner then linkProjectV2ToRepository, two mutations; a quick second one is refused", async () => {
  const r = rig({ handlers: { list: LIST, create: { createProjectV2: { projectV2: P("PVT_new", { title: "Roadmap" }) } }, link: { linkProjectV2ToRepository: { repository: { id: "R_repo1" } } } } });
  const a = await r.call("POST", "/api/projects", { title: "Roadmap" });
  assert.deepEqual([a.status, a.json.project.id, a.json.project.linked], [201, "PVT_new", true]);
  assert.deepEqual(r.names(), ["list", "create", "link"]);
  assert.deepEqual(vars(r.calls[1]), { owner: "O_org1", title: "Roadmap" });
  assert.deepEqual(vars(r.calls[2]), { project: "PVT_new", repo: "R_repo1" });
  assert.equal((await r.call("POST", "/api/projects", { title: "Again" })).status, 429);
  assert.equal((await r.call("POST", "/api/projects", { title: " " })).status, 400);
});

test("new project: created but not linked is reported as 'link-failed' with the project; a scope error creates nothing", async () => {
  const r = rig({ handlers: { list: LIST, create: { createProjectV2: { projectV2: P("PVT_new") } }, link: { code: 1, out: JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] }), err: "" } } });
  const a = await r.call("POST", "/api/projects", { title: "Roadmap" });
  assert.deepEqual([a.status, a.json.error.code, a.json.error.project.id], [502, "link-failed", "PVT_new"]);
  const s = rig({ handlers: { list: LIST, create: { code: 1, out: JSON.stringify({ errors: [{ type: "INSUFFICIENT_SCOPES", message: "x" }] }), err: "" } } });
  const b = await s.call("POST", "/api/projects", { title: "Roadmap" });
  assert.deepEqual([b.status, b.json.error.code], [403, "scope"]);
  assert.ok(!s.names().includes("link"));
});

test("a write clears what the list remembered, so a new project shows up", async () => {
  let lists = 0;
  const r = rig({ handlers: { list: () => { lists++; return LIST; }, create: { createProjectV2: { projectV2: P("PVT_new") } }, link: { linkProjectV2ToRepository: { repository: { id: "R" } } } } });
  await r.call("GET", "/api/projects");
  await r.call("GET", "/api/projects");
  assert.equal(lists, 1);
  await r.call("POST", "/api/projects", { title: "Roadmap" });
  await r.call("GET", "/api/projects");
  assert.equal(lists, 2, "the read after the write asks GitHub again");
});

test("unknown paths and unknown projects", async () => {
  const r = rig({ handlers: HANDLERS() });
  assert.equal((await r.call("GET", "/api/projects/PVT_a/nothing")).handled, false);
  assert.equal((await r.call("GET", "/api/projectsx")).handled, false);
  assert.equal((await r.call("GET", "/api/projects/detect/x")).handled, false);
  const req = new EventEmitter(); req.method = "GET"; req.headers = {};
  let status = 0;
  const api = createProjects({ projectOf: () => null, gh: async () => ({ code: 0, out: "", err: "" }) });
  await api.handle(req, { writeHead: (c) => { status = c; }, end: () => {} }, new URL("/api/projects", "http://x"), "nope");
  assert.equal(status, 404);
});
