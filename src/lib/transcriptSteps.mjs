// The agent page's live view, as pure functions over the steps the server sends (server/transcript.mjs): merge new chunks into
// what the page holds, fold a tool call's result into the call, group runs of tool calls, and pick out what the page highlights
// (the original prompt, the latest output, open questions, the hand-back report). No React, no DOM: tests/agent-live.test.mjs.
// A step: { key: "<byte offset>.<n>", k: user|text|tool|ask|plan|handback|result, at, ... } (see server/transcript.mjs).

const part = (key) => { const [a, b] = String(key).split("."); return [Number(a) || 0, Number(b) || 0]; };
/** Order of two step keys: by the row's byte offset, then by the step's place in its row. */
export const byKey = (x, y) => { const [a, b] = part(x.key), [c, d] = part(y.key); return a - c || b - d; };

/** `list` plus `incoming`, each key once (the newer copy wins), in transcript order. Neither argument is changed. */
export function mergeSteps(list, incoming) {
  const by = new Map(list.map((s) => [s.key, s]));
  for (const s of incoming) by.set(s.key, s);
  return [...by.values()].sort(byKey);
}

/**
 * Raw steps -> what the page draws. A `result` step disappears into its call: the call gets state "ok" | "err" ("run" while no
 * result came), an ask / plan gets `answered`. A hand-back is "done" at once (it is the agent's last word).
 */
export function foldSteps(steps) {
  const res = new Map();
  for (const s of steps) if (s.k === "result") res.set(s.for, s);
  const out = [];
  for (const s of steps) {
    if (s.k === "result") continue;
    if (s.k === "tool") { const r = res.get(s.id); out.push({ ...s, state: r ? (r.err ? "err" : "ok") : "run" }); }
    else if (s.k === "ask" || s.k === "plan") out.push({ ...s, answered: res.has(s.id) });
    else out.push(s);
  }
  return out;
}

/** Blocks for the timeline: a run of tool calls is ONE block (`tools`), everything else is a block of its own. */
export function groupItems(items) {
  const out = [];
  for (const s of items) {
    const last = out[out.length - 1];
    if (s.k === "tool" && last?.type === "tools") last.items.push(s);
    else if (s.k === "tool") out.push({ type: "tools", key: s.key, items: [s] });
    else out.push({ type: "one", key: s.key, item: s });
  }
  return out;
}

/** The first message the agent got: its prompt. */
export const promptOf = (items) => items.find((s) => s.k === "user") ?? null;
/** What the agent said last (its latest output), or null. */
export const latestText = (items) => { for (let i = items.length - 1; i >= 0; i--) if (items[i].k === "text") return items[i]; return null; };
/** Questions / plan approvals nobody answered yet, oldest first. */
export const openQuestions = (items) => items.filter((s) => (s.k === "ask" || s.k === "plan") && !s.answered);
/** The newest hand-back report, or null. */
export const handbackOf = (items) => { for (let i = items.length - 1; i >= 0; i--) if (items[i].k === "handback") return items[i]; return null; };

/** The last `n` items of the list, and whether older ones are held back. */
export const lastN = (items, n) => ({ shown: items.length > n ? items.slice(items.length - n) : items, hidden: Math.max(0, items.length - n) });

const LOG_LINES_PER_STEP = 40;
const LOG_LINE_MAX = 600;
const cutLine = (s) => (s.length > LOG_LINE_MAX ? s.slice(0, LOG_LINE_MAX) + "…" : s);

/**
 * The steps as the lines of a terminal-style log (the "Open log" modal): [{ key, kind, mark, text }] where `kind` colours the line
 * (prompt, say, tool, ok, err, run, ask, plan, report) and `mark` is its gutter symbol. A step's text is split at its line breaks
 * (a long one is cut) so the log streams line by line; the first line carries the mark, the others are indented. Plain text only.
 */
export function logLines(items, labels = { answered: "answered" }) {
  const out = [];
  const push = (s, kind, mark, text) => {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const cut = lines.length > LOG_LINES_PER_STEP;
    (cut ? [...lines.slice(0, LOG_LINES_PER_STEP), "…"] : lines).forEach((l, i) => out.push({ key: `${s.key}:${out.length}`, kind, mark: i === 0 ? mark : "", text: cutLine(l) }));
  };
  for (const s of items) {
    if (s.k === "user") push(s, "prompt", ">", s.text);
    else if (s.k === "text") push(s, "say", "●", s.text);
    else if (s.k === "tool") push(s, s.state === "err" ? "err" : s.state === "ok" ? "ok" : "run", s.state === "err" ? "✗" : s.state === "ok" ? "✓" : "…", `${s.tool}${s.desc ? "  " + s.desc : ""}`);
    else if (s.k === "ask") {
      for (const q of s.questions ?? []) push(s, "ask", "?", [q.header && `[${q.header}]`, q.q].filter(Boolean).join(" ") + (q.options.length ? `\n  ${q.options.map((o, i) => `${i + 1}) ${o}`).join("   ")}` : ""));
      if (!(s.questions ?? []).length) push(s, "ask", "?", "");
      if (s.answered) push(s, "ok", "✓", labels.answered);
    } else if (s.k === "plan") push(s, "plan", "§", s.text);
    else if (s.k === "handback") push(s, "report", "◆", s.text);
  }
  return out;
}
