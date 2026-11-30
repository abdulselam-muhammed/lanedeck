// lanedeck plugin hook logic (SubagentStop), kept apart from the script so tests and the script share it. Dependency-free Node (>= 18).
import fs from "node:fs";
import path from "node:path";

// "Map changes:", "**Map changes**: none", "**Map changes:**", any case, at the start of a line
export const MAP_CHANGES = /^[\s>*_#-]*(?:\*\*|__)?\s*Map changes\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?/im;
export const REASON = "This project keeps its work map in .lanedeck/map.md. Do not edit map.md yourself. End your final report with a `Map changes:` section: one line per change (step, new state, PR or reference), or `Map changes: none`.";

/** Subagent types that only read: they never owe a Map changes section. */
export const READ_ONLY_AGENTS = new Set(["explore", "plan", "claude-code-guide", "web-fetch", "statusline-setup", "fork"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const CHANGING_COMMAND = /\bgit\s+(?:[^\n;&|]*?\s)?(?:commit|push)\b|\bgh\s+pr\s+create\b/;

/** What the tail of a transcript shows: { handback, lastText, changed } (handback: the SubagentHandback message, lastText: the last assistant text, changed: it edited files or committed/pushed/opened a PR). */
export function readTranscript(transcriptPath) {
  const res = { handback: "", lastText: "", changed: false };
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const size = fs.fstatSync(fd).size, len = Math.min(size, 262144);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line)?.message; } catch { continue; } // a cut first line
        if (msg?.role && msg.role !== "assistant") continue;
        const content = Array.isArray(msg?.content) ? msg.content : typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : [];
        let text = "";
        for (const b of content) {
          if (b?.type === "text" && typeof b.text === "string") text += b.text + "\n";
          else if (b?.type === "tool_use") {
            if (b.name === "SubagentHandback" && typeof b.input?.message === "string") res.handback += b.input.message + "\n";
            else if (WRITE_TOOLS.has(b.name)) res.changed = true;
            else if (SHELL_TOOLS.has(b.name) && typeof b.input?.command === "string" && CHANGING_COMMAND.test(b.input.command)) res.changed = true;
          }
        }
        if (text.trim()) res.lastText = text;
      }
    } finally { fs.closeSync(fd); }
  } catch { /* unreadable: nothing known */ }
  return res;
}

/** The text a subagent handed back with the SubagentHandback tool, from the tail of its transcript. */
export const handbackText = (transcriptPath) => readTranscript(transcriptPath).handback;

/**
 * Pure decision: { block: boolean, reason?: string }.
 * `hasMap`: the project has .lanedeck/map.md; `reportText`: extra report text (handback / last text from the transcript);
 * `changed`: the transcript shows the subagent changed something (unknown counts as "nothing changed": never block blindly).
 */
export function decide(input, { hasMap = false, reportText = "", changed = false } = {}) {
  if (!input || typeof input !== "object") return { block: false };
  if (input.stop_hook_active === true) return { block: false }; // already continued once because of a stop hook: never loop
  if (!hasMap) return { block: false };
  if (typeof input.agent_type === "string" && READ_ONLY_AGENTS.has(input.agent_type.toLowerCase())) return { block: false };
  if (!changed) return { block: false };
  const last = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  if (MAP_CHANGES.test(last) || MAP_CHANGES.test(String(reportText))) return { block: false };
  return { block: true, reason: REASON };
}

/** The nearest folder at or above `start` (at most 10 levels) that has .lanedeck/map.md, or null. */
export function findMapDir(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 10; i++) {
    for (const name of [".lanedeck", ".selam-deck"]) {
      try { if (fs.statSync(path.join(dir, name, "map.md")).isFile()) return dir; } catch { /* not here */ }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** Hook entry: the JSON text from stdin -> { code, reason? } (code 2 = block, `reason` goes to stderr). Never throws. */
export function run(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return { code: 0 }; } // never break a session over bad input
  if (input?.stop_hook_active === true) return { code: 0 };
  const dir = findMapDir(typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd());
  let report = "", changed = false;
  if (dir && typeof input.agent_transcript_path === "string") {
    const t = readTranscript(input.agent_transcript_path);
    report = t.handback + t.lastText; // older Claude Code versions send no last_assistant_message
    changed = t.changed;
  }
  const d = decide(input, { hasMap: !!dir, reportText: report, changed });
  return d.block ? { code: 2, reason: d.reason } : { code: 0 };
}
