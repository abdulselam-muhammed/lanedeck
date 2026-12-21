// GET /api/agents/:id/transcript: one agent's transcript as readable STEPS for its live view in lanedeck (the agent page).
// Read-only: it reads ~/.claude/projects/<dir>/<session>/subagents/agent-<id>.jsonl and writes nothing. Local-only (the route
// sits behind the settings guard), because unlike the board's one-line `step` this carries the agent's own words.
//   (no query)     the LAST chunk of the file
//   ?after=<off>   what was appended since byte <off> (the live poll; whole lines only)
//   ?before=<off>  the chunk that ends at byte <off> ("Load earlier")
// Answer: { from, to, size, steps }: the chunk's byte range, the file size now, and the steps of its rows. A tool call's result
// is its own `result` step (it may arrive in a later chunk); the page folds it into the call (src/lib/transcriptSteps.mjs).
// Nothing is ever rendered as HTML: every text is plain text with a size cap; a tool call is only its name and the short
// safe line of actionLine (a target's basename, a search pattern, the call's own description), never a command or a file's content.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { actionLine } from "./inbox.mjs";

const SAFE = /^[\w-]{1,80}$/;
/** Bytes read per request: a long transcript comes in chunks. */
export const CHUNK = 512 * 1024;
const TEXT_MAX = 12000;
const cap = (s, n = TEXT_MAX) => { const t = String(s ?? ""); return t.length > n ? t.slice(0, n) + "…" : t; };
const ASKING = new Set(["AskUserQuestion"]);

/** A text field out of a tool input that may name its text differently (the hand-back report). */
function reportOf(input) {
  const i = input && typeof input === "object" ? input : {};
  for (const k of ["report", "summary", "message", "text", "result", "content"]) if (typeof i[k] === "string" && i[k].trim()) return i[k];
  const all = Object.values(i).filter((v) => typeof v === "string" && v.trim());
  return all.join("\n\n");
}

/**
 * Rows -> steps. `rows`: [{ row, off }] (the parsed JSON line and its byte offset, which keys the step).
 * Step kinds: user {text} · text {text} · tool {id, tool, desc} · ask {id, questions:[{q, header, options}]} · plan {id, text}
 * · handback {id, text} · result {for, err}. Every step has `key` (stable: "<offset>.<n>") and `at` (ms or null).
 */
export function rowsToSteps(rows) {
  const out = [];
  for (const { row: r, off } of rows) {
    const content = r?.message?.content;
    const at = Date.parse(r?.timestamp) || null;
    let n = 0;
    const key = () => `${off}.${n++}`;
    if (r?.type === "user") {
      if (typeof content === "string") { if (content.trim()) out.push({ key: key(), k: "user", at, text: cap(content) }); continue; }
      if (!Array.isArray(content)) continue;
      const text = content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
      if (text.trim()) out.push({ key: key(), k: "user", at, text: cap(text) });
      for (const b of content) if (b?.type === "tool_result" && typeof b.tool_use_id === "string") out.push({ key: key(), k: "result", at, for: b.tool_use_id, err: !!b.is_error });
      continue;
    }
    if (r?.type !== "assistant" || !Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) out.push({ key: key(), k: "text", at, text: cap(b.text) });
      else if (b?.type === "tool_use" && typeof b.name === "string") {
        const id = typeof b.id === "string" ? b.id : key();
        const input = b.input && typeof b.input === "object" ? b.input : {};
        if (ASKING.has(b.name)) {
          const qs = Array.isArray(input.questions) ? input.questions : [];
          out.push({ key: key(), k: "ask", at, id, questions: qs.slice(0, 6).map((q) => ({ q: cap(q?.question, 600), header: cap(q?.header, 60), options: (Array.isArray(q?.options) ? q.options : []).slice(0, 8).map((o) => cap(o?.label ?? o, 120)) })) });
        } else if (b.name === "ExitPlanMode") out.push({ key: key(), k: "plan", at, id, text: cap(input.plan) });
        else if (b.name === "SubagentHandback") out.push({ key: key(), k: "handback", at, id, text: cap(reportOf(input)) });
        else out.push({ key: key(), k: "tool", at, id, tool: cap(b.name, 80), desc: actionLine(b.name, input) });
      }
    }
  }
  return out;
}

/** Whole lines of buf (utf8) with their byte offsets (`base` = the buffer's offset in the file). A cut first line is dropped when `cutStart`. */
export function linesOf(buf, base, cutStart) {
  const out = [];
  let pos = 0;
  if (cutStart) { const nl = buf.indexOf(10); if (nl < 0) return { rows: [], from: base + buf.length, to: base + buf.length }; pos = nl + 1; }
  const from = base + pos;
  let to = from;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break; // a half-written last line waits for the next read
    const line = buf.toString("utf8", pos, nl).trim();
    if (line) { try { out.push({ row: JSON.parse(line), off: base + pos }); } catch { /* not a row */ } }
    pos = nl + 1;
    to = base + pos;
  }
  return { rows: out, from, to };
}

/** Read a byte range of the transcript file and turn it into steps. `mode`: "tail" | { after } | { before }. */
export function readChunk(file, mode = "tail", chunk = CHUNK) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    let start, end, cutStart;
    if (mode && typeof mode === "object" && "after" in mode) { start = Math.min(Math.max(0, mode.after | 0), size); end = Math.min(size, start + chunk * 4); cutStart = false; }
    else if (mode && typeof mode === "object" && "before" in mode) { end = Math.min(Math.max(0, mode.before | 0), size); start = Math.max(0, end - chunk); cutStart = start > 0; }
    else { end = size; start = Math.max(0, size - chunk); cutStart = start > 0; }
    const buf = Buffer.alloc(Math.max(0, end - start));
    const got = readSync(fd, buf, 0, buf.length, start);
    const { rows, from, to } = linesOf(buf.subarray(0, got), start, cutStart);
    // A chunk that ends before the end of the file (before / a huge after) keeps its `to` at the last whole line.
    return { from, to: mode && typeof mode === "object" && "before" in mode ? Math.min(end, Math.max(to, from)) : to, size, steps: rowsToSteps(rows) };
  } finally { closeSync(fd); }
}

/**
 * The transcript file of a listed agent, or null (an unknown id, or a folder name that is not a plain name).
 * Also used by the live channel (server/live/machine.mjs), which follows the file while the agent's page is open.
 * @param {string} id
 * @param {{ agents: () => Promise<{ agents: { id: string, session: string, dir: string }[] }>, root?: string }} deps
 */
export async function transcriptFile(id, { agents, root = path.join(os.homedir(), ".claude", "projects") }) {
  if (!SAFE.test(String(id))) return null;
  const a = (await agents()).agents.find((x) => x.id === id);
  if (!a || !SAFE.test(a.dir) || !SAFE.test(a.session)) return null;
  return path.join(root, a.dir, a.session, "subagents", `agent-${id}.jsonl`);
}

/**
 * @param {string} id the agent id
 * @param {URLSearchParams} q
 * @param {{ agents: () => Promise<{ agents: { id: string, session: string, dir: string }[] }>, root?: string }} deps
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function agentTranscript(id, q, { agents, root = path.join(os.homedir(), ".claude", "projects") }) {
  if (!SAFE.test(String(id))) return { status: 400, body: { error: "bad-id" } };
  const file = await transcriptFile(id, { agents, root });
  if (!file) return { status: 404, body: { error: "unknown-agent" } };
  const num = (k) => (q.has(k) && /^\d{1,15}$/.test(q.get(k)) ? Number(q.get(k)) : null);
  const after = num("after"), before = num("before");
  try {
    statSync(file);
    return { status: 200, body: readChunk(file, after !== null ? { after } : before !== null ? { before } : "tail") };
  } catch { return { status: 404, body: { error: "no-transcript" } }; }
}
