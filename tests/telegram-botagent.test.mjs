// The Telegram bot agent (#95): the lanedeck MCP tools of a project, the run tokens, the loopback route, the stdio MCP server, the
// fast commands and the whole path with a FAKE Telegram and a FAKE Claude CLI (tests/fixtures/fake-claude.mjs) that really starts
// server/mcp/lanedeck-mcp.mjs from the run's --mcp-config and calls lanedeck through it. No real Claude run, no network but loopback.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTelegram } from "../server/telegram/bot.mjs";
import { createApi } from "../server/telegram/api.mjs";
import { runArgs } from "../server/telegram/chat.mjs";
import { projectDirName } from "../server/telegram/chat-logic.mjs";
import { agentArgs, BUILTIN_DENY, systemPrompt } from "../server/telegram/botagent.mjs";
import { createTokens } from "../server/mcp/tokens.mjs";
import { createProjectTools, ToolError } from "../server/mcp/tools.mjs";
import { createMcpHttp, refusal } from "../server/mcp/http.mjs";
import { allowedToolNames, TOOL_NAMES } from "../server/mcp/defs.mjs";
import { parseFlow } from "../server/mcp/flow.mjs";
import { targetOf } from "../server/mcp/stdio.mjs";
import { createGuard } from "../server/guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fixtures", "fake-claude.mjs");
const MCP = path.join(HERE, "..", "server", "mcp", "lanedeck-mcp.mjs");
const TOKEN_A = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghij";
const TOKEN_B = "654321:ZYXWVUTSRQPONMLKJIHGFEDCBA_jihgfedcba";
const S1 = "11111111-1111-4111-8111-111111111111";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const until = async (cond, ms = 10000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); } };
const qfile = (title, q) => `# ${title}\n\n## Q1 — ${q}\n\n**Options:**\n- A) Yes\n- B) No\n\n**Suggested:** B\n`;
const MAP = "# Map\n\n```flow\n> you: decide the login style\n== Login | now | the first stage\n- Form | done | ui\n- Tokens | now | api | short-lived\n  - Refresh | next\n== Billing | later\n```\n";

function fakeTelegram() {
  const f = { calls: [], updates: [], next: 500 };
  f.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const params = JSON.parse(init.body);
    f.calls.push({ method, params, bot: String(url).includes(TOKEN_A) ? "a" : "b" });
    const reply = (obj) => ({ status: 200, json: async () => obj });
    if (method === "getUpdates") return reply({ ok: true, result: f.updates.splice(0) });
    if (method === "sendMessage") { const id = f.next++; f.calls.at(-1).id = id; return reply({ ok: true, result: { message_id: id } }); }
    return reply({ ok: true, result: true });
  };
  f.sent = () => f.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
  f.texts = () => f.sent().map((c) => c.params.text);
  return f;
}

/** Two demo projects (a = "Alpha", b = "Beta"), each with its own inbox, agents, transcripts and bot; one lanedeck MCP route. */
async function setup({ chatB = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgagent-"));
  const mk = (id, title, q) => {
    const repo = path.join(dir, `demo-${id}`);
    const inbox = path.join(repo, ".lanedeck", "inbox"); fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, `01-${id}.md`), qfile(title, q));
    const cdir = path.join(dir, "claude", projectDirName(repo)); fs.mkdirSync(cdir, { recursive: true });
    return { repo, inbox, cdir };
  };
  const A = mk("a", "Alpha work", "Use cookies for alpha?");
  const B = mk("b", "Beta work", "Ship beta on Friday?");
  // project a: one idle session (S1) and one agent with a log
  fs.writeFileSync(path.join(A.cdir, `${S1}.jsonl`), jsonl([{ type: "user", message: { role: "user", content: "Fix the login page" }, cwd: A.repo }, { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }]));
  const logDir = path.join(A.cdir, "sess-a", "subagents"); fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, "agent-aaa111.jsonl"), jsonl([
    { type: "user", message: { content: "Build the login form" }, timestamp: "2026-01-01T10:00:00Z" },
    { type: "assistant", message: { content: [{ type: "text", text: "Starting with the form." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "rm -rf secret-dir && cat /etc/passwd", description: "Run the tests" } }] }, timestamp: "2026-01-01T10:01:00Z" },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "PASSWORD=hunter2 file contents" }] } },
  ]));
  const t0 = Date.now();
  const agents = {
    a: [{ id: "aaa111", session: "sess-a", name: "Build login", state: "run", asking: true, branch: "feat/login", step: "Writing tests", bornAt: t0 - 125e3, lastAt: t0 - 5e3 }],
    b: [{ id: "bbb222", session: "sess-b", name: "Beta secret agent", state: "done", bornAt: t0 - 60e3, lastAt: t0 - 1e3 }],
  };
  const P = { a: A, b: B };
  const read = (pid) => fs.readdirSync(P[pid].inbox).map((n) => ({ name: n, text: fs.readFileSync(path.join(P[pid].inbox, n), "utf8"), mtime: 1, proto: true }));
  const inboxOf = (pid) => (P[pid] ? { dir: P[pid].inbox, files: read(pid), agents: agents[pid], protocol: pid === "a" ? { map: MAP } : null } : null);
  const cfg = {
    ui: { lang: "en" }, tools: {},
    projects: [
      { id: "a", name: "Alpha", repo: "demo/alpha", repoPath: A.repo, claudeProjectDir: A.cdir, telegram: { token: TOKEN_A, chat: { enabled: true, timeoutMin: 15 } } },
      { id: "b", name: "Beta", repo: "demo/beta", repoPath: B.repo, claudeProjectDir: B.cdir, telegram: { token: TOKEN_B, chat: { enabled: chatB, timeoutMin: 15 } } },
    ],
  };
  const projectOf = (pid) => cfg.projects.find((p) => p.id === pid) ?? null;
  const boards = { a: { prs: [{ number: 7, title: "Add login", author: "alice", stage: "ready", why: "green and clean", ci: { pass: 3, fail: 0, run: 0, queue: 0, failed: [] } }, { number: 9, title: "Billing <draft>", author: "bob", stage: "ci-failed", draft: true, ci: { pass: 1, fail: 1, run: 1, queue: 0, failed: ["unit"] } }] }, b: { prs: [{ number: 99, title: "Beta only PR", stage: "ready" }] } };
  const jobs = { "demo/alpha": [{ workflow: "CI", job: "unit", status: "completed", conclusion: "failure", branch: "feat/login" }], "demo/beta": [{ workflow: "CI", job: "beta-job", status: "completed" }] };
  let tg = null;
  const tokens = createTokens();
  const tools = createProjectTools({
    projectOf, inboxOf, boardOf: (pid) => boards[pid] ?? null, ciJobs: (pid) => jobs[projectOf(pid)?.repo] ?? [],
    issuesOf: async (pid, f) => ({ total: 1, items: [{ number: pid === "a" ? 3 : 33, title: `${pid === "a" ? "Alpha" : "Beta"} issue ${f.q}`, state: "open", author: "alice", labels: [], comments: 0 }] }),
    sendToSession: (ctx, sid, m) => tg.chat.sendToSession(ctx, sid, m),
  });
  let guard = null;
  let mcpHttp = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const refused = guard.check(req);
    if (refused) { res.writeHead(refused[0]); return res.end(); }
    if (!(await mcpHttp.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  guard = createGuard({ port });
  mcpHttp = createMcpHttp({ tokens, tools, isLocal: guard.isLocal });
  const logFile = path.join(dir, "fake-cli.jsonl");
  process.env.FAKE_CLAUDE_LOG = logFile;
  const net = fakeTelegram();
  const stateFile = path.join(dir, "telegram-state.json");
  tg = createTelegram({
    stateFile, getConfig: () => cfg, inboxOf, fetchImpl: net.fetch, sleep: async () => {}, log: () => {}, tools,
    agent: { tokens, mcpUrl: `http://127.0.0.1:${port}/api/mcp/call`, configDir: dir },
    chat: { claude: () => ({ file: process.execPath, pre: [FAKE] }), typingMs: 20, queueTickMs: 30 },
  });
  const runs = () => { try { return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const close = () => { tg.stop(); server.close(); setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a process still holds a file */ } }, 300).unref?.(); };
  return { dir, A, B, cfg, net, tg, tokens, tools, port, runs, close, boards, stateFile };
}
const priv = (id, text, extra = {}) => ({ update_id: id, message: { message_id: id, chat: { id: 42, type: "private" }, text, ...extra } });
async function paired(s, pid = "a") {
  s.tg.attach(pid, { id: pid === "a" ? 1 : 2, username: `${pid}_bot`, first_name: pid });
  const api = createApi(pid === "a" ? TOKEN_A : TOKEN_B, s.net.fetch);
  s.net.updates.push(priv(1, `/start ${s.tg.status(pid).pairCode}`));
  await s.tg.pollOnce(pid, api);
  s.net.calls.length = 0;
  return async (...ups) => { s.net.updates.push(...ups); await s.tg.pollOnce(pid, api); };
}
const idle = (s, pid = "a") => !s.tg.chat.running(pid);
const stateOf = async (s) => { await new Promise((r) => setTimeout(r, 350)); return JSON.parse(fs.readFileSync(s.stateFile, "utf8")); };

// ---------- pure parts ----------
test("run tokens: bound to one project, resolved by value, revoked, expire on their own", () => {
  let t = 1000;
  const tokens = createTokens({ now: () => t });
  const a = tokens.issue("a", { runId: "r1", ttlMs: 5000 });
  const b = tokens.issue("b", { runId: "r2", ttlMs: 5000 });
  assert.ok(a.length >= 40 && a !== b);
  assert.deepEqual(tokens.resolve(a), { pid: "a", runId: "r1" });
  assert.deepEqual(tokens.resolve(b), { pid: "b", runId: "r2" });
  assert.equal(tokens.resolve(a + "x"), null);
  assert.equal(tokens.resolve(""), null);
  assert.equal(tokens.resolve(null), null);
  tokens.revoke(a);
  assert.equal(tokens.resolve(a), null, "revoked when the run ends");
  t += 5001;
  assert.equal(tokens.resolve(b), null, "expired");
  assert.equal(tokens.size(), 0);
  assert.throws(() => tokens.issue("../x"), /bad project id/);
});

test("the bot agent's argv: only the lanedeck tools, no built-in tool, strict MCP config, no bypass", () => {
  const args = agentArgs({ sid: S1, isNew: true, mcpConfig: "/tmp/x/mcp.json", prompt: systemPrompt("Alpha", "ar") });
  assert.deepEqual(args.slice(0, 3), ["-p", "--session-id", S1]);
  assert.equal(args[args.indexOf("--tools") + 1], "", "--tools \"\": no built-in tool");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--mcp-config") + 1], "/tmp/x/mcp.json");
  const allowed = args[args.indexOf("--allowedTools") + 1].split(",");
  assert.deepEqual(allowed, TOOL_NAMES.map((n) => `mcp__lanedeck__${n}`));
  assert.deepEqual(allowed, allowedToolNames());
  assert.deepEqual(args[args.indexOf("--disallowedTools") + 1].split(","), BUILTIN_DENY);
  for (const t of ["Bash", "Read", "Write", "Edit", "WebFetch", "Grep", "Glob"]) assert.ok(BUILTIN_DENY.includes(t));
  assert.deepEqual(args.slice(args.indexOf("--permission-prompts"), args.indexOf("--permission-prompts") + 2), ["--permission-prompts", "none"]);
  assert.ok(!args.some((a) => /dangerously|bypass|--permission-mode/i.test(a)), "never a bypass flag");
  assert.match(args[args.indexOf("--append-system-prompt") + 1], /lanedeck assistant for the project "Alpha"[\s\S]*Reply in Arabic/);
  assert.deepEqual(agentArgs({ sid: S1, isNew: false, mcpConfig: "f", prompt: "p" }).slice(0, 3), ["-p", "--resume", S1]);
  assert.ok(!agentArgs({ sid: S1, isNew: false, mcpConfig: "f", prompt: "p", prompts: false }).includes("--permission-prompts"));
  assert.match(systemPrompt('Al"pha\nX', "en"), /project "Al pha X"/, "the name cannot break out of its quotes");
});

test("the work map's flow block is read on the server like on the page", () => {
  const f = parseFlow(MAP);
  assert.deepEqual(f.callouts, [{ kind: "you", text: "decide the login style" }]);
  assert.equal(f.stages.length, 2);
  assert.deepEqual(f.stages[0].steps.map((x) => [x.label, x.status, x.tag]), [["Form", "done", "ui"], ["Tokens", "now", "api"]]);
  assert.deepEqual(f.stages[0].steps[1].children.map((x) => x.label), ["Refresh"]);
  assert.equal(f.stages[1].status, "later");
  assert.equal(parseFlow("no map"), null);
});

test("the MCP stdio server only ever calls lanedeck on loopback", () => {
  assert.ok(targetOf("http://127.0.0.1:4981/api/mcp/call"));
  assert.ok(targetOf("http://[::1]:4981/api/mcp/call"));
  for (const u of ["https://127.0.0.1:4981/api/mcp/call", "http://example.com/api/mcp/call", "http://127.0.0.1:4981/api/other", "nonsense"]) assert.equal(targetOf(u), null, u);
});

test("the route refuses remote callers, browsers and other content types", () => {
  const req = (h = {}, method = "POST") => ({ method, headers: { "content-type": "application/json", ...h } });
  const local = () => true, remote = () => false;
  assert.equal(refusal(req(), local), null);
  assert.equal(refusal(req(), remote)[0], 403);
  assert.equal(refusal(req({ origin: "http://127.0.0.1:4981" }), local)[0], 403);
  assert.equal(refusal(req({ "sec-fetch-site": "same-origin" }), local)[0], 403);
  assert.equal(refusal(req({ "content-type": "text/plain" }), local)[0], 415);
  assert.equal(refusal(req({}, "GET"), local)[0], 405);
});

// ---------- the tools of a project ----------
test("tools: each answer is one project's data; a project can never read another's", async () => {
  const s = await setup();
  try {
    const A = { pid: "a", runId: "r" };
    const q = JSON.parse(await s.tools.call(A, "questions", {}));
    assert.deepEqual(q.open.map((x) => [x.file, x.id, x.suggested]), [["01-a.md", "Q1", "B"]]);
    assert.deepEqual(q.open[0].options.map((o) => o.letter), ["A", "B"]);
    assert.ok(!JSON.stringify(q).includes("beta") && !JSON.stringify(q).includes("Beta"));
    const ag = JSON.parse(await s.tools.call(A, "agents", {}));
    assert.deepEqual(ag.agents.map((x) => [x.id, x.state, x.needsYou, x.branch, x.lastStep, x.ranFor]), [["aaa111", "run", "question", "feat/login", "Writing tests", "2m 00s"]]);
    const log = JSON.parse(await s.tools.call(A, "agent_log", { agent_id: "aaa111" }));
    assert.deepEqual(log.steps.map((x) => x.kind), ["message to it", "said", "tool"]);
    const flat = JSON.stringify(log);
    assert.ok(!flat.includes("rm -rf") && !flat.includes("passwd") && !flat.includes("hunter2"), "never a command or a tool's output");
    assert.match(flat, /Run the tests/);
    const map = JSON.parse(await s.tools.call(A, "map", {}));
    assert.equal(map.stages[0].title, "Login");
    assert.equal(map.stages[0].steps[1].steps[0].label, "Refresh");
    assert.deepEqual(JSON.parse(await s.tools.call(A, "inbox", {})).files.map((f) => f.name), ["01-a.md"]);
    assert.match(await s.tools.call(A, "inbox", { file: "01-a.md" }), /Use cookies for alpha/);
    const prs = JSON.parse(await s.tools.call(A, "prs", {}));
    assert.deepEqual(prs.rows.map((p) => [p.number, p.stage]), [[7, "ready"], [9, "ci-failed"]]);
    const ci = JSON.parse(await s.tools.call(A, "ci", {}));
    assert.deepEqual(ci.recentJobs.map((j) => j.job), ["unit"]);
    assert.deepEqual(ci.pullRequests.find((p) => p.number === 9).ci.failed, ["unit"]);
    const iss = JSON.parse(await s.tools.call(A, "issues", { search: "login" }));
    assert.deepEqual(iss.items.map((i) => i.number), [3]);
    // project b's things, asked with project a's binding: never found
    await assert.rejects(() => s.tools.call(A, "inbox", { file: "01-b.md" }), (e) => e instanceof ToolError && /no inbox file/.test(e.message));
    await assert.rejects(() => s.tools.call(A, "agent_log", { agent_id: "bbb222" }), /no agent bbb222 in this project/);
    await assert.rejects(() => s.tools.call(A, "answer", { file: "01-b.md", id: "Q1", answer: "A" }), /no open question/);
    await assert.rejects(() => s.tools.call(A, "questions", { project: "b" }), /unknown argument: project/, "no tool takes a project");
    await assert.rejects(() => s.tools.call(A, "agents", { limit: 999 }), /from 1 to 40/);
    await assert.rejects(() => s.tools.call(A, "inbox", { file: "../../etc/passwd" }), /not valid/);
    await assert.rejects(() => s.tools.call(A, "nope", {}), /unknown tool/);
    await assert.rejects(() => s.tools.call({ pid: "zzz" }, "questions", {}), /project is gone/);
    // and b sees only b
    const qb = JSON.parse(await s.tools.call({ pid: "b" }, "questions", {}));
    assert.deepEqual(qb.open.map((x) => x.file), ["01-b.md"]);
  } finally { s.close(); }
});

test("answer: writes the **Answer:** line through the protocol writer; answered or stale questions are refused", async () => {
  const s = await setup();
  try {
    const A = { pid: "a" };
    await assert.rejects(() => s.tools.call(A, "answer", { file: "01-a.md", id: "Q1", answer: "z" }), /has no option Z/);
    const r = JSON.parse(await s.tools.call(A, "answer", { file: "01-a.md", id: "Q1", answer: "b" }));
    assert.deepEqual(r, { ok: true, file: "01-a.md", id: "Q1", answer: "B" });
    assert.match(fs.readFileSync(path.join(s.A.inbox, "01-a.md"), "utf8"), /\n\*\*Answer:\*\* B\n/);
    await assert.rejects(() => s.tools.call(A, "answer", { file: "01-a.md", id: "Q1", answer: "A" }), /already answered/);
    await assert.rejects(() => s.tools.call(A, "answer", { file: "01-a.md", id: "Q7", answer: "A" }), /no open question Q7/);
    const q = JSON.parse(await s.tools.call(A, "questions", {}));
    assert.deepEqual(q.open, []);
    assert.deepEqual(q.answeredWaiting.map((x) => [x.id, x.answer]), [["Q1", "B"]]);
    assert.doesNotMatch(fs.readFileSync(path.join(s.B.inbox, "01-b.md"), "utf8"), /Answer/, "project b untouched");
  } finally { s.close(); }
});

test("the loopback route: the token alone fixes the project; a revoked or missing token gets nothing", async () => {
  const s = await setup();
  try {
    const post = (token, body, headers = {}) => fetch(`http://127.0.0.1:${s.port}/api/mcp/call`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-lanedeck-run": token } : {}), ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const ta = s.tokens.issue("a", { runId: "r1" });
    const tb = s.tokens.issue("b", { runId: "r2" });
    const ra = await post(ta, { tool: "questions", args: {} });
    assert.equal(ra.status, 200);
    assert.match(ra.body.text, /alpha/);
    assert.doesNotMatch(ra.body.text, /beta/i);
    const rb = await post(tb, { tool: "questions", args: {} });
    assert.match(rb.body.text, /beta/);
    assert.doesNotMatch(rb.body.text, /alpha/i);
    const sneaky = await post(ta, { tool: "inbox", args: { file: "01-b.md" }, project: "b" });
    assert.equal(sneaky.body.ok, false, "a project in the body changes nothing");
    assert.equal((await post(null, { tool: "questions" })).status, 401);
    s.tokens.revoke(ta);
    assert.equal((await post(ta, { tool: "questions" })).status, 401);
    assert.equal((await post(tb, { tool: "questions" }, { origin: `http://127.0.0.1:${s.port}` })).status, 403, "a browser page cannot call it");
    assert.equal((await post(tb, { tool: "questions" }, { "x-forwarded-for": "1.2.3.4" })).status, 403, "nor anything through a proxy or tunnel");
  } finally { s.close(); }
});

test("the stdio MCP server lists the tools and forwards a call with its token", async () => {
  const s = await setup();
  try {
    const token = s.tokens.issue("a", { runId: "r" });
    const child = spawn(process.execPath, [MCP], { env: { ...process.env, LANEDECK_MCP_URL: `http://127.0.0.1:${s.port}/api/mcp/call`, LANEDECK_MCP_TOKEN: token }, stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    const got = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); got.set(m.id, m); } });
    const rpc = async (id, method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); await until(() => got.has(id)); return got.get(id); };
    const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "lanedeck");
    const list = await rpc(2, "tools/list", {});
    assert.deepEqual(list.result.tools.map((t) => t.name), TOOL_NAMES);
    for (const t of list.result.tools) assert.ok(!JSON.stringify(t.inputSchema).includes("project"), `${t.name} takes no project`);
    const call = await rpc(3, "tools/call", { name: "questions", arguments: {} });
    assert.equal(call.result.isError, false);
    assert.match(call.result.content[0].text, /Use cookies for alpha/);
    const bad = await rpc(4, "tools/call", { name: "inbox", arguments: { file: "01-b.md" } });
    assert.equal(bad.result.isError, true);
    assert.equal((await rpc(5, "nope/what", {})).error.code, -32601);
    s.tokens.revoke(token);
    const ended = await rpc(6, "tools/call", { name: "questions", arguments: {} });
    assert.equal(ended.result.isError, true);
    assert.match(ended.result.content[0].text, /run has ended/);
    child.stdin.end();
  } finally { s.close(); }
});

// ---------- the whole path ----------
test("a free message goes to the bot agent: empty folder, only lanedeck tools, private config removed after the run, token revoked; the next one resumes", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, "mcp questions"));
    await until(() => idle(s) && s.runs().length === 1);
    const run = s.runs()[0];
    const sid = run.args[run.args.indexOf("--session-id") + 1];
    assert.match(sid, UUID, "a new session with a known id");
    assert.ok(run.args.includes("--strict-mcp-config"));
    assert.equal(run.args[run.args.indexOf("--tools") + 1], "");
    assert.deepEqual(run.args[run.args.indexOf("--allowedTools") + 1].split(","), allowedToolNames());
    assert.ok(!run.args.some((a) => /dangerously|bypass/i.test(a)));
    const folder = path.join(s.dir, "telegram", "agent", "a");
    assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(folder), "cwd = the project's own empty folder");
    assert.deepEqual(fs.readdirSync(folder), []);
    const cfgFile = run.args[run.args.indexOf("--mcp-config") + 1];
    assert.ok(!fs.existsSync(cfgFile) && !fs.existsSync(path.dirname(cfgFile)), "the per-run config file is gone after the run");
    const srv = run.mcp.mcpServers.lanedeck;
    assert.equal(srv.args[0], MCP);
    assert.match(srv.env.LANEDECK_MCP_URL, /^http:\/\/127\.0\.0\.1:\d+\/api\/mcp\/call$/);
    assert.equal(s.tokens.resolve(srv.env.LANEDECK_MCP_TOKEN), null, "the run's token died with the run");
    const lastCall = s.net.sent().at(-1);
    const last = lastCall.params.text;
    assert.doesNotMatch(last, /^<b>/, "a clean answer: no title line (#104)");
    assert.equal(lastCall.params.reply_to_message_id, 2, "one message replying to the user's message");
    assert.match(last, /Use cookies for alpha/, "the answer came through the real MCP server");
    assert.doesNotMatch(last, /beta/i);
    assert.equal((await stateOf(s)).projects.a.chat.agentSession, sid, "kept for the next message");
    assert.equal(s.tg.status("a").chat.agent.session, true);
    await send(priv(3, "hello again"));
    await until(() => idle(s) && s.runs().length === 2);
    assert.deepEqual(s.runs()[1].args.slice(0, 3), ["-p", "--resume", sid]);
    assert.notEqual(s.runs()[1].args[s.runs()[1].args.indexOf("--mcp-config") + 1], cfgFile, "a new config file (and token) per run");
  } finally { s.close(); }
});

test("send_to_session: the agent hands a message to the latest idle session and gets its answer; a reply to the note goes to that session", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, 'mcp send_to_session {"message":"please fix it"}'));
    await until(() => idle(s) && s.runs().length === 2);
    const [agentRun, workRun] = s.runs();
    assert.ok(agentRun.args.includes("--mcp-config"));
    assert.deepEqual(workRun.args, runArgs(S1), "the work session is resumed as in #93, no MCP config");
    assert.equal(workRun.stdin, "please fix it");
    assert.equal(fs.realpathSync(workRun.cwd), fs.realpathSync(s.A.repo));
    const note = s.net.sent().find((c) => /Passed to the session/.test(c.params.text));
    assert.ok(note, "the chat is told where the message went");
    assert.equal(note.params.reply_to_message_id, 2, "the note about what was passed replies to the user's message");
    assert.equal(s.net.sent().at(-1).params.reply_to_message_id, 2, "and so does the relayed answer");
    assert.equal(s.net.sent().filter((c) => c.params.reply_markup?.inline_keyboard?.some((r) => r.some((b) => b.callback_data === "cx"))).length, 0, "no Stop button anywhere");
    const last = s.net.sent().at(-1).params.text;
    assert.match(last, /send_to_session: Session &quot;Fix the login page&quot;: answered:|send_to_session: Session "Fix the login page": answered:/);
    assert.match(last, /You said: please fix it/);
    const log = s.tg.status("a").chat.log;
    assert.equal(log.length, 2);
    // a reply to the note goes straight to the session, not to the assistant
    await send(priv(3, "and the tests", { reply_to_message: { message_id: note.id } }));
    await until(() => idle(s) && s.runs().length === 3);
    assert.deepEqual(s.runs()[2].args, runArgs(S1));
  } finally { s.close(); }
});

test("routing: a reply about a session and a /sessions choice go to the session; /new starts a new assistant session", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, "hi"));
    await until(() => idle(s) && s.runs().length === 1);
    const first = s.runs()[0].args[s.runs()[0].args.indexOf("--session-id") + 1];
    s.tg.chat.remember("a", 777, S1); // e.g. an "agent done" message about S1
    await send(priv(3, "direct", { reply_to_message: { message_id: 777 } }));
    await until(() => idle(s) && s.runs().length === 2);
    assert.deepEqual(s.runs()[1].args, runArgs(S1));
    await send({ update_id: 4, callback_query: { id: "cb4", from: { id: 42 }, data: `cs:${S1}`, message: { message_id: 1, text: "x", chat: { id: 42, type: "private" } } } });
    await send(priv(5, "chosen"));
    await until(() => idle(s) && s.runs().length === 3);
    assert.deepEqual(s.runs()[2].args, runArgs(S1), "the session picked with /sessions");
    await send(priv(6, "/new"));
    assert.match(s.net.sent().at(-1).params.text, /new conversation/);
    await send(priv(7, "fresh"));
    await until(() => idle(s) && s.runs().length === 4);
    const r4 = s.runs()[3].args;
    assert.equal(r4[1], "--session-id", "/new also clears the /sessions choice: back to the assistant, new session");
    assert.notEqual(r4[2], first);
    // the page's Reset assistant does the same
    s.tg.resetAgent("a");
    assert.equal(s.tg.status("a").chat.agent.session, false);
  } finally { s.close(); }
});

test("a stored assistant session that no longer exists: a new one is started once, with the same message", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, "one"));
    await until(() => idle(s) && s.runs().length === 1);
    const old = s.runs()[0].args[2];
    process.env.FAKE_CLAUDE_GONE = old;
    await send(priv(3, "two"));
    await until(() => idle(s) && s.runs().length === 3);
    delete process.env.FAKE_CLAUDE_GONE;
    assert.deepEqual(s.runs()[1].args.slice(1, 3), ["--resume", old]);
    assert.equal(s.runs()[2].args[1], "--session-id");
    assert.equal(s.runs()[2].stdin, "two");
    assert.match(s.net.sent().at(-1).params.text, /You said: two/);
    assert.equal((await stateOf(s)).projects.a.chat.agentSession, s.runs()[2].args[2]);
  } finally { delete process.env.FAKE_CLAUDE_GONE; s.close(); }
});

test("/stop ends the assistant and the session run it started; nothing else", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, "hang"));
    await until(() => s.tg.chat.running("a") && s.runs().length === 1);
    await send(priv(3, "queued for later"));
    assert.match(s.net.sent().at(-1).params.text, /still running/);
    await send(priv(4, "/stop"));
    await until(() => idle(s));
    assert.match(s.net.texts().find((x) => /Stopped/.test(x)) ?? "", /Stopped/);
    assert.equal(s.runs().length, 1);
  } finally { s.close(); }
});

test("/stop while the assistant waits for a session: both runs end (only those)", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, 'mcp send_to_session {"message":"hang"}'));
    await until(() => s.runs().length === 2 && s.tg.status("a").chat.running?.title.includes("→"));
    assert.match(s.tg.status("a").chat.running.title, /lanedeck assistant · Alpha → Fix the login page/);
    await send(priv(3, "/stop"));
    await until(() => idle(s) && s.tg.status("a").chat.log.length === 2); // each process ends on its own: either may be logged first
    const log = s.tg.status("a").chat.log;
    assert.deepEqual(log.map((e) => e.error), ["stopped", "stopped"], "the session run and the assistant run");
    assert.equal(s.runs().length, 2, "nothing else was started");
  } finally { s.close(); }
});

test("fast commands are answered by lanedeck itself, with no AI run", async () => {
  const s = await setup({ chatB: false });
  try {
    const send = await paired(s);
    await send(priv(2, "/status"));
    const st = s.net.sent().at(-1).params.text;
    assert.match(st, /^<b>Alpha<\/b>/);
    assert.match(st, /Questions: 1 open · 0 answered/);
    assert.match(st, /Agents: 1 working · 1 need you/);
    assert.match(st, /Pull requests: 2 open · 1 ready to merge · 1 CI failed/);
    await send(priv(3, "/agents"));
    const ag = s.net.sent().at(-1).params.text;
    assert.match(ag, /Build login · Running · 2m 00s · <code>feat\/login<\/code> · ⚠ waits for your answer/);
    assert.doesNotMatch(ag, /Beta/);
    await send(priv(4, "/prs"));
    const pr = s.net.sent().at(-1).params.text;
    assert.match(pr, /#7 Add login\n {3}Ready to merge · CI ✓3 ✗0/);
    assert.match(pr, /#9 Billing &lt;draft&gt;\n {3}CI failed · draft · CI ✓1 ✗1 ⏳1/);
    s.net.calls.length = 0;
    await send(priv(5, "/questions"));
    const msgs = s.net.sent();
    assert.match(msgs[0].params.text, /1 open question/);
    assert.match(msgs[1].params.text, /Use cookies for alpha/);
    assert.match(msgs[1].params.reply_markup.inline_keyboard[0][0].callback_data, /^q:[0-9a-f]{8}:A$/, "with its answer buttons");
    // a reply to that question message answers it
    await send(priv(6, "B", { reply_to_message: { message_id: msgs[1].id } }));
    assert.match(fs.readFileSync(path.join(s.A.inbox, "01-a.md"), "utf8"), /\*\*Answer:\*\* B/);
    assert.equal(s.runs().length, 0, "no AI run for any of these");
    // project b has chatting off: its fast commands still work, a free message does not reach any AI
    const sendB = await paired(s, "b");
    await sendB(priv(10, "/status"));
    assert.match(s.net.sent().at(-1).params.text, /^<b>Beta<\/b>/);
    await sendB(priv(11, "hello"));
    assert.match(s.net.sent().at(-1).params.text, /off for this project/);
    assert.equal(s.runs().length, 0);
  } finally { s.close(); }
});

test("/help with the assistant lists the commands", async () => {
  const s = await setup();
  try {
    const send = await paired(s);
    await send(priv(2, "/help"));
    const h = s.net.sent().at(-1).params.text;
    for (const c of ["/questions", "/agents", "/status", "/prs", "/sessions", "/new", "/stop"]) assert.ok(h.includes(c), c);
    assert.match(h, /never sees the code/);
  } finally { s.close(); }
});
