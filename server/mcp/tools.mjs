// The lanedeck tools of a project (#95), as plain functions: the MCP server's tools (server/mcp/http.mjs -> call()) and the
// Telegram bot's fast commands (/questions, /agents, /status, /prs in server/telegram/bot.mjs) read the SAME data here.
// Every function takes the project id that lanedeck fixed for the caller (a run token's project, or the bot's project); there is
// no argument that names a project, so a tool can only ever see that one project's data. Read-only, except `answer` (the
// protocol writer, server/telegram/answer.mjs) and `send_to_session` (the Telegram chat runner, server/telegram/chat.mjs).
// Inputs are validated; outputs are small JSON texts with capped strings and lists (the model reads them, never as HTML).
import path from "node:path";
import { statSync } from "node:fs";
import { TOOL_NAMES } from "./defs.mjs";
import { parseFlow } from "./flow.mjs";
import { readChunk } from "../transcript.mjs";
import { writeAnswer } from "../telegram/answer.mjs";
import { answeredQuestions, openQuestions } from "../telegram/logic.mjs";
import { formatDuration, isSessionId } from "../telegram/chat-logic.mjs";
import { parseList } from "../issues/logic.mjs";

export const OUT_MAX = 16000; // characters of one tool answer
const FILE = /^[\w][\w .-]{0,120}\.md$/;
const QID = /^[A-Z]{1,8}\d{1,3}$/;
const SAFE = /^[\w-]{1,80}$/;
const cap = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };
const capBlock = (s, n) => { const t = String(s ?? ""); return t.length > n ? t.slice(0, n) + "\n…(cut)" : t; };
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/** A refusal the model sees as the tool's error text. */
export class ToolError extends Error { constructor(msg) { super(msg); this.tool = true; } }
const bad = (msg) => { throw new ToolError(msg); };

/** Validate an argument object against simple rules; unknown keys are refused. */
function argsOf(args, spec) {
  const a = args == null ? {} : args;
  if (typeof a !== "object" || Array.isArray(a)) bad("arguments must be an object");
  for (const k of Object.keys(a)) if (!(k in spec)) bad(`unknown argument: ${k}`);
  const out = {};
  for (const [k, r] of Object.entries(spec)) {
    const v = a[k];
    if (v === undefined || v === null) { if (r.required) bad(`missing argument: ${k}`); out[k] = r.def; continue; }
    if (r.type === "int") { if (!Number.isInteger(v) || v < r.min || v > r.max) bad(`${k} must be a whole number from ${r.min} to ${r.max}`); out[k] = v; }
    else if (r.type === "str") {
      if (typeof v !== "string") bad(`${k} must be a string`);
      const t = v.trim();
      if (r.required && !t) bad(`${k} is empty`);
      if (t.length > r.max) bad(`${k} is longer than ${r.max} characters`);
      if (r.re && t && !r.re.test(t)) bad(`${k} is not valid`);
      if (r.oneOf && !r.oneOf.includes(t)) bad(`${k} must be one of ${r.oneOf.join(", ")}`);
      out[k] = t || r.def;
    }
  }
  return out;
}

/** The JSON text of a tool answer, never longer than OUT_MAX. */
export function toText(data) {
  const s = typeof data === "string" ? data : JSON.stringify(data); // compact: the model reads it, fewer tokens
  return s.length > OUT_MAX ? s.slice(0, OUT_MAX) + "\n…(cut: ask for less)" : s;
}

/**
 * @param {object} o
 * @param {(pid: string) => object|null} o.projectOf      the project's config (name, repo, claudeProjectDir)
 * @param {(pid: string) => { dir: string|null, files: object[], agents: object[], protocol?: object|null } | null} o.inboxOf   the last read of the project
 * @param {(pid: string) => void} [o.refresh]             read the project again (after an answer was written)
 * @param {(pid: string) => object|null} [o.boardOf]      the PR board of the project (server/prs/board.mjs), or null while loading
 * @param {(pid: string, limit: number) => object[]|null} [o.ciJobs]   the latest CI jobs of the project's repo (server/ci/http.mjs jobsOf)
 * @param {(pid: string, filter: object) => Promise<object>} [o.issuesOf]   one page of the repo's issues (server/issues/issues.mjs list)
 * @param {(ctx: object, sid: string|null, message: string) => Promise<{ status: string, text: string, title?: string }>} [o.sendToSession]
 */
export function createProjectTools({ projectOf, inboxOf, refresh = () => {}, boardOf = () => null, ciJobs = () => null, issuesOf = null, sendToSession = null, now = Date.now }) {
  const box = (pid) => inboxOf(pid) ?? { dir: null, files: [], agents: [], protocol: null };

  // ---------- the data (also the fast commands) ----------
  function questionsData(pid) {
    const files = box(pid).files ?? [];
    return {
      open: openQuestions(files).map((q) => ({ file: q.file, id: q.id, title: cap(q.title, 300), options: q.options.map((o) => ({ letter: o.letter, text: cap(o.text, 200) })), suggested: q.suggested || null })),
      answeredWaiting: answeredQuestions(files).map((q) => ({ file: q.file, id: q.id, title: cap(q.title, 200), answer: cap(q.answer, 200) })),
    };
  }
  /** The project's agents, newest first: [{ id, title, state, needsYou, sub, ranFor, lastActive, branch, lastStep, session }]. */
  function agentsData(pid, { limit = 15 } = {}) {
    return [...(box(pid).agents ?? [])].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).slice(0, limit).map((a) => ({
      id: String(a.id), title: cap(a.name, 120), state: a.state ?? null,
      needsYou: a.asking ? "question" : a.permissionTool ? "permission" : null,
      sub: !!a.parent,
      ranFor: formatDuration(Math.max(0, (a.lastAt || 0) - (a.bornAt || a.startedAt || a.lastAt || 0))),
      lastActive: iso(a.lastAt), branch: a.branch ?? null, lastStep: cap(a.step, 200) || null, session: isSessionId(a.session) ? a.session : null,
    }));
  }
  /** The open PRs of the board: { loading, error, rows: [{ number, title, author, stage, why, draft, mine, ci }] }. */
  function prsData(pid) {
    const b = boardOf(pid);
    if (!b) return { loading: true, rows: [] };
    return {
      loading: false, error: b.error ? cap(typeof b.error === "string" ? b.error : b.error.message ?? "error", 200) : null,
      rows: (Array.isArray(b.prs) ? b.prs : []).slice(0, 60).map((p) => ({
        number: p.number, title: cap(p.title, 140), author: p.author ?? null, stage: p.stage ?? null, why: cap(p.why, 160) || null, draft: !!p.draft, mine: !!p.mine,
        ci: p.ci ? { pass: p.ci.pass ?? 0, fail: p.ci.fail ?? 0, running: p.ci.run ?? 0, queued: p.ci.queue ?? 0, failed: (p.ci.failed ?? []).slice(0, 6).map((n) => cap(n, 80)) } : null,
      })),
    };
  }
  /** The counts of /status. */
  function statusData(pid) {
    const q = questionsData(pid);
    const agents = agentsData(pid, { limit: 200 });
    const prs = prsData(pid);
    return {
      questions: q.open.length, answeredWaiting: q.answeredWaiting.length,
      running: agents.filter((a) => a.state === "run" || a.state === "wait").length,
      needsYou: agents.filter((a) => a.needsYou && a.state !== "done" && a.state !== "stopped").length,
      prs: prs.loading ? null : { open: prs.rows.length, ready: prs.rows.filter((p) => p.stage === "ready").length, ciFailed: prs.rows.filter((p) => p.stage === "ci-failed").length },
    };
  }

  // ---------- the tools ----------
  async function answer(pid, args) {
    const a = argsOf(args, { file: { type: "str", required: true, max: 124, re: FILE }, id: { type: "str", required: true, max: 12, re: QID }, answer: { type: "str", required: true, max: 1000 } });
    const b = box(pid);
    const q = openQuestions(b.files ?? []).find((x) => x.file === a.file && x.id === a.id);
    if (!q) {
      const was = answeredQuestions(b.files ?? []).some((x) => x.file === a.file && x.id === a.id);
      bad(was ? `${a.id} in ${a.file} is already answered` : `no open question ${a.id} in ${a.file} (it may have changed: ask the questions tool again)`);
    }
    if (/^[A-Za-z]$/.test(a.answer) && q.options.length && !q.options.some((o) => o.letter === a.answer.toUpperCase())) bad(`${a.id} has no option ${a.answer.toUpperCase()}`);
    const text = /^[A-Za-z]$/.test(a.answer) && q.options.length ? a.answer.toUpperCase() : a.answer;
    let r;
    try { r = writeAnswer(b.dir, a.file, a.id, text); } catch { r = { ok: false, reason: "unsafe" }; }
    if (!r.ok) bad(r.reason === "answered" ? `${a.id} is already answered` : r.reason === "notfound" ? `${a.id} is no longer in ${a.file}` : "the answer could not be written");
    // read the project again before answering, so a following `questions` call already sees it answered (bounded wait)
    try { await Promise.race([Promise.resolve(refresh(pid)), new Promise((r) => setTimeout(r, 3000).unref?.())]); } catch { /* the watcher reads it anyway */ }
    return { ok: true, file: a.file, id: a.id, answer: cap(text, 200) };
  }

  function agentLog(pid, args) {
    const a = argsOf(args, { agent_id: { type: "str", required: true, max: 80, re: SAFE }, steps: { type: "int", min: 1, max: 60, def: 20 } });
    const ag = (box(pid).agents ?? []).find((x) => String(x.id) === a.agent_id);
    const dir = projectOf(pid)?.claudeProjectDir;
    if (!ag || !dir || !SAFE.test(String(ag.session ?? ""))) bad(`no agent ${a.agent_id} in this project (ask the agents tool for ids)`);
    const file = path.join(dir, ag.session, "subagents", `agent-${ag.id}.jsonl`);
    let chunk;
    try { statSync(file); chunk = readChunk(file, "tail"); } catch { bad("this agent's log is not readable"); }
    const steps = [];
    for (const s of chunk.steps) {
      const at = iso(s.at);
      if (s.k === "user") steps.push({ at, kind: "message to it", text: cap(s.text, 300) });
      else if (s.k === "text") steps.push({ at, kind: "said", text: cap(s.text, 500) });
      else if (s.k === "tool") steps.push({ at, kind: "tool", tool: cap(s.tool, 60), what: cap(s.desc, 160) || null });
      else if (s.k === "ask") steps.push({ at, kind: "asked", text: cap(s.questions.map((q) => q.q).join(" / "), 400) });
      else if (s.k === "plan") steps.push({ at, kind: "plan", text: cap(s.text, 500) });
      else if (s.k === "handback") steps.push({ at, kind: "report", text: cap(s.text, 1500) });
      else if (s.k === "result" && s.err) steps.push({ at, kind: "tool error" });
    }
    return { agent: { id: String(ag.id), title: cap(ag.name, 120), state: ag.state ?? null }, steps: steps.slice(-a.steps) };
  }

  function mapData(pid) {
    const b = box(pid);
    let flow = b.protocol?.map ? parseFlow(b.protocol.map) : null;
    if (!flow) for (const f of b.files ?? []) { flow = parseFlow(f.text); if (flow) break; }
    if (!flow) return { map: null, note: "this project has no work map" };
    const step = (s, depth) => ({ label: cap(s.label, 160), state: s.status, ...(s.tag ? { tag: cap(s.tag, 40) } : {}), ...(s.note ? { note: cap(s.note, 200) } : {}), ...(depth < 2 && s.children.length ? { steps: s.children.slice(0, 30).map((c) => step(c, depth + 1)) } : {}) });
    return {
      callouts: flow.callouts.slice(0, 10).map((c) => ({ kind: c.kind, text: cap(c.text, 300) })),
      stages: flow.stages.slice(0, 40).map((s) => ({ title: cap(s.title, 160), state: s.status, ...(s.note ? { note: cap(s.note, 200) } : {}), steps: s.steps.slice(0, 40).map((x) => step(x, 1)) })),
    };
  }

  function inboxData(pid, args) {
    const a = argsOf(args, { file: { type: "str", max: 124, re: FILE } });
    const files = box(pid).files ?? [];
    if (!a.file) return { files: files.slice(0, 200).map((f) => ({ name: f.name, modified: iso(f.mtime), chars: String(f.text ?? "").length })) };
    const f = files.find((x) => x.name === a.file);
    if (!f) bad(`no inbox file ${a.file} (ask the inbox tool without a file for the list)`);
    return `${f.name}\n\n${capBlock(f.text, 12000)}`;
  }

  function ciData(pid, args) {
    const a = argsOf(args, { limit: { type: "int", min: 1, max: 50, def: 20 } });
    const prs = prsData(pid);
    const jobs = ciJobs(pid, a.limit);
    return {
      pullRequests: prs.loading ? "loading" : prs.rows.filter((p) => p.ci).map((p) => ({ number: p.number, title: p.title, stage: p.stage, ci: p.ci })),
      recentJobs: Array.isArray(jobs) ? jobs.slice(0, a.limit).map((j) => ({ workflow: cap(j.workflow, 80), job: cap(j.job, 80), status: j.status ?? null, conclusion: j.conclusion ?? null, branch: j.branch ?? null, pr: j.pr ?? null, created: j.createdAt ?? null })) : [],
    };
  }

  async function issuesData(pid, args) {
    const a = argsOf(args, { search: { type: "str", max: 100, def: "" }, state: { type: "str", max: 6, oneOf: ["open", "closed", "all"], def: "open" } });
    if (!issuesOf) bad("issues are not available here");
    const f = parseList(new URLSearchParams({ state: a.state, q: a.search }));
    if (!f.ok) bad("that search is not valid");
    const r = await issuesOf(pid, f.value);
    if (r?.error) bad(`GitHub: ${cap(r.error.text ?? r.error.code ?? "error", 160)}`);
    return { total: r?.total ?? 0, items: (r?.items ?? []).slice(0, 30).map((i) => ({ number: i.number, title: cap(i.title, 160), state: i.state, author: i.author, labels: (i.labels ?? []).map((l) => l.name).slice(0, 6), comments: i.comments, updated: i.updated })) };
  }

  async function send(ctx, args) {
    const a = argsOf(args, { message: { type: "str", required: true, max: 4000 }, session_id: { type: "str", max: 36 } });
    if (a.session_id && !isSessionId(a.session_id)) bad("session_id must be a session UUID");
    if (!sendToSession) bad("sending to a session is not available here");
    const r = await sendToSession(ctx, a.session_id ?? null, a.message);
    const head = r.title ? `Session "${cap(r.title, 80)}": ` : "";
    if (r.status === "done") return `${head}answered:\n\n${capBlock(r.text, OUT_MAX - 200)}`;
    if (r.status === "queued") return `${head}busy — queued. Its answer will be posted to the chat on its own when it runs.`;
    if (r.status === "timeout") return `${head}timed out.${r.text ? `\n\nPartial answer:\n${capBlock(r.text, 4000)}` : ""}`;
    bad(`${head}${r.text || r.status}`);
  }

  /**
   * One tool call. `ctx.pid` is the project lanedeck bound the caller to (never from the arguments). Resolves the answer text;
   * throws ToolError for a refusal the model should read.
   */
  async function call(ctx, name, args) {
    const pid = ctx?.pid;
    if (!pid || !projectOf(pid)) bad("this run's project is gone");
    if (!TOOL_NAMES.includes(name)) bad(`unknown tool ${String(name).slice(0, 40)}`);
    switch (name) {
      case "questions": argsOf(args, {}); return toText(questionsData(pid));
      case "answer": return toText(await answer(pid, args));
      case "agents": { const a = argsOf(args, { limit: { type: "int", min: 1, max: 40, def: 15 } }); return toText({ now: iso(now()), agents: agentsData(pid, a) }); }
      case "agent_log": return toText(agentLog(pid, args));
      case "map": argsOf(args, {}); return toText(mapData(pid));
      case "inbox": return toText(inboxData(pid, args));
      case "prs": { argsOf(args, {}); const p = prsData(pid); return toText(p.loading ? { loading: true, note: "the pull requests are being read; ask again in a minute" } : p); }
      case "ci": return toText(ciData(pid, args));
      case "issues": return toText(await issuesData(pid, args));
      case "send_to_session": return toText(await send(ctx, args));
    }
    return bad("unknown tool");
  }

  return { call, questionsData, agentsData, prsData, statusData };
}
