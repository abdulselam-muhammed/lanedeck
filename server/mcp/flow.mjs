// The work map's ```flow block, read on the server (the same rules as src/lib/inbox/flow.ts parseFlow, which renders it on the
// page). Used by the lanedeck MCP tool `map` (server/mcp/tools.mjs). Pure: text in, data out.
//   > now|you|wait: text          a call-out
//   == stage title | state | note
//   - step | state | tag | note   (two spaces more: a step inside a step)
export const FLOW_RE = /```flow\r?\n([\s\S]*?)```/;
export const FLOW_STATES = ["done", "now", "you", "wait", "next", "later", "deferred", "blocked"];
const flowState = (s) => (s && FLOW_STATES.includes(s) ? s : "later");

/** { callouts: [{ kind, text }], stages: [{ title, status, note, steps: [{ label, status, tag, note, children }] }] }, or null without a flow block. */
export function parseFlow(text) {
  const m = String(text ?? "").match(FLOW_RE);
  if (!m) return null;
  const flow = { callouts: [], stages: [] };
  let stage = null, step = null;
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const call = raw.match(/^>\s*(now|you|wait)\s*:\s*(.+)$/);
    if (call) { flow.callouts.push({ kind: call[1], text: call[2].trim() }); continue; }
    const st = raw.match(/^==\s*(.+)$/);
    if (st) {
      const [title, status, note = ""] = st[1].split("|").map((x) => x.trim());
      stage = { title, status: flowState(status), note, steps: [] };
      flow.stages.push(stage);
      step = null;
      continue;
    }
    const it = raw.match(/^(\s*)-\s*(.+)$/);
    if (it && stage) {
      const [label, status, tag = "", note = ""] = it[2].split("|").map((x) => x.trim());
      const item = { label, status: flowState(status), tag, note, children: [] };
      if (it[1].length >= 2 && step) step.children.push(item);
      else { stage.steps.push(item); step = item; }
    }
  }
  return flow;
}
