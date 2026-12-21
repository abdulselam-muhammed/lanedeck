// Writing an answer into a question of an inbox file: the "**Answer:** X" line the protocol defines (docs/PROTOCOL.md "Answers"),
// placed at the end of the question's block. The dashboard page itself only copies "Q1: A" for the human to hand to the agent, so
// this is the one place the server writes an answer; it is used by the Telegram buttons and replies.
import path from "node:path";
import { isPlainFile, readPlain, replacePlain } from "../safepath.mjs";
import { plainLines } from "../question.mjs";

const HEAD = /^##\s+([A-Z]{1,8}\d{1,3})\b/;
const ANSWER = /^\s*\*\*(?:Answer|\u0627\u0644\u062c\u0648\u0627\u0628)\s*:\*\*\s*\S/i;
const EMPTY_ANSWER = /^(\s*\*\*(?:Answer|\u0627\u0644\u062c\u0648\u0627\u0628)\s*:\*\*)\s*$/i; // a placeholder line waiting to be filled
const FILE = /^[\w][\w .-]{0,120}\.md$/;

/**
 * The text with `**Answer:** <answer>` added under question `id`. { ok: true, text } or { ok: false, reason: "notfound" | "answered" }.
 * Pure: the file is not touched here.
 */
export function withAnswer(text, id, answer) {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const plain = plainLines(lines);
  let start = -1, end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (!plain[i]) continue;
    const m = lines[i].match(HEAD);
    if (start < 0) { if (m && m[1] === id) start = i; continue; }
    if (/^#{1,2}\s/.test(lines[i])) { end = i; break; }
  }
  if (start < 0) return { ok: false, reason: "notfound" };
  for (let i = start + 1; i < end; i++) if (plain[i] && ANSWER.test(lines[i])) return { ok: false, reason: "answered" };
  const text1 = String(answer).replace(/\s+/g, " ").trim();
  for (let i = start + 1; i < end; i++) {
    const m = plain[i] && lines[i].match(EMPTY_ANSWER);
    if (m) { lines[i] = m[1] + " " + text1; return { ok: true, text: lines.join("\n").replace(/\n/g, eol) }; } // fill the empty **Answer:** line
  }
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--; // after the last text line, before the blank ones
  const line = "**Answer:** " + text1;
  lines.splice(at, 0, "", line);
  return { ok: true, text: lines.join("\n").replace(/\n/g, eol) };
}

/** Write the answer into <inboxDir>/<file> (a plain .md file in the inbox, never a link). Same result shape as withAnswer, plus reason "unsafe". */
export function writeAnswer(inboxDir, file, id, answer) {
  if (!FILE.test(String(file)) || !inboxDir) return { ok: false, reason: "unsafe" };
  const p = path.join(inboxDir, file);
  if (!isPlainFile(p)) return { ok: false, reason: "unsafe" };
  const cur = readPlain(p);
  if (cur == null) return { ok: false, reason: "unsafe" };
  const r = withAnswer(cur, id, answer);
  if (!r.ok) return r;
  replacePlain(p, r.text);
  return { ok: true };
}
