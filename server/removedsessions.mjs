// Main sessions removed from lanedeck ("Remove from lanedeck" on a session card): a permanent hide, kept in lanedeck's own data
// folder (next to the config file) as removed-sessions.json. Unlike the hidden list (server/hiddenagents.mjs) it never expires
// and "Show archived" does not bring them back: only Settings -> General -> "Removed sessions" restores one. Claude Code's
// transcripts are never deleted, moved or written: lanedeck only stops showing the session (and its subagents).
import fs from "node:fs";
import path from "node:path";
import { configPath } from "./config.mjs";
import { isSessionId } from "./telegram/chat-logic.mjs";

export const removedFile = () => path.join(path.dirname(configPath()), "removed-sessions.json");
const MAX = 2000;

/** { [sessionId]: { at, name } } from the file; {} when it is missing or unreadable. */
function load(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const src = j && typeof j === "object" && j.removed && typeof j.removed === "object" ? j.removed : {};
    const out = {};
    for (const [k, v] of Object.entries(src)) if (isSessionId(k) && v && Number.isFinite(v.at)) out[k] = { at: v.at, name: typeof v.name === "string" ? v.name.slice(0, 200) : "" };
    return out;
  } catch { return {}; }
}
function save(file, removed) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, removed }, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** The removed sessions, newest first: [{ id, name, at }]. */
export const removedList = (file = removedFile()) => Object.entries(load(file)).map(([id, v]) => ({ id, ...v })).sort((a, b) => b.at - a.at);

/**
 * action "remove" (one session id, with its name for the Settings list) | "restore" (one id) -> the list now.
 * Throws a 400-status error on bad input.
 */
export function changeRemoved(action, body, { file = removedFile(), now = Date.now() } = {}) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (action !== "remove" && action !== "restore") throw bad("action must be remove or restore");
  const id = String(body?.id ?? "");
  if (!isSessionId(id)) throw bad("id must be a session id");
  const cur = load(file);
  if (action === "restore") delete cur[id];
  else {
    cur[id] = { at: now, name: typeof body?.name === "string" ? body.name.replace(/\s+/g, " ").trim().slice(0, 200) : "" };
    const keep = Object.entries(cur).sort((a, b) => b[1].at - a[1].at).slice(0, MAX);
    for (const k of Object.keys(cur)) if (!keep.some(([x]) => x === k)) delete cur[k];
  }
  save(file, cur);
  return removedList(file);
}

/** The agents reply with `removed: true` on every removed main session (the pages leave them and their subagents out). */
export function withRemoved(value, file = removedFile()) {
  const ids = load(file);
  if (!Object.keys(ids).length || !Array.isArray(value?.sessions)) return value;
  return { ...value, sessions: value.sessions.map((s) => (ids[s.id] ? { ...s, removed: true } : s)) };
}
