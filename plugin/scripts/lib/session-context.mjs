// lanedeck plugin hook logic (SessionStart), kept apart from the script so tests and the script share it. Dependency-free Node (>= 18).
// Builds the text Claude Code adds to a new session's context: the state rebuilt from git and .lanedeck/ (branch, last commits,
// uncommitted files, the map's now line and its now/next steps, open tasks) and then .lanedeck/handoff.md with its age.
// It acts only in a project that has a .lanedeck/ folder (the working folder or a parent up to the git root); elsewhere it returns "".
// Never blocks and never throws: every git call has a timeout and runs in parallel, every read is wrapped, and the whole run
// is cut off after a deadline with whatever was collected. The output stays under MAX_CHARS, and the handoff is cut last.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

export const MAX_CHARS = 9000;
export const GIT_TIMEOUT_MS = 1500;
export const DEADLINE_MS = 1800;
const LIST_MAX = 15, COMMITS = 10, LINE_MAX = 160;
const READ_MAX = 64 * 1024;

const clip = (s, n = LINE_MAX) => { const t = String(s).replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readHead = (p, max = READ_MAX) => {
  const fd = fs.openSync(p, "r");
  try { const buf = Buffer.alloc(max); const n = fs.readSync(fd, buf, 0, max, 0); return buf.toString("utf8", 0, n).replace(/\r\n?/g, "\n"); } finally { fs.closeSync(fd); }
};

/** The folder that holds .lanedeck/: `cwd` or a parent up to the git root (the folder with .git). With no git root only `cwd` counts. null when there is none. */
export function findProject(cwd) {
  let start;
  try { start = path.resolve(cwd); } catch { return null; }
  let gitRoot = null;
  for (let d = start, i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(d, ".git"))) { gitRoot = d; break; }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  for (let d = start, i = 0; i < 40; i++) {
    if (isDir(path.join(d, ".lanedeck"))) return d;
    if (!gitRoot || d === gitRoot) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** git with an argument array, a timeout, capped output, no prompt. Resolves to stdout, or "" on any failure. */
function git(cwd, args, timeout = GIT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile("git", ["--no-optional-locks", ...args], { cwd, timeout, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, out) => resolve(err ? "" : String(out)));
    } catch { resolve(""); }
  });
}

/** The `> now:` line, and the steps / stages marked now or next, from the flow block of map.md. */
export function readMap(text) {
  const out = { now: "", items: [] };
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let inFlow = false, sawFlow = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (/^```+\s*flow\b/.test(l)) { inFlow = true; sawFlow = true; continue; }
    if (inFlow && /^```+\s*$/.test(l)) { inFlow = false; continue; }
    if (sawFlow && !inFlow) continue;
    const now = /^>\s*now\s*:\s*(.*)$/i.exec(l);
    if (now) { if (!out.now) out.now = clip(now[1]); continue; }
    const m = /^(?:==|-)\s+(.*)$/.exec(l);
    if (!m) continue;
    const cells = m[1].split("|").map((c) => c.trim());
    const state = (cells[1] || "").toLowerCase();
    if ((state === "now" || state === "next") && cells[0]) out.items.push({ state, label: clip(cells[0] + (cells[2] ? ` (${cells[2]})` : ""), 120) });
  }
  out.items.sort((a, b) => (a.state === b.state ? 0 : a.state === "now" ? -1 : 1));
  return out;
}

/** Titles of the task files in .lanedeck/inbox/ that are still open: not "_" or "." files, and not a file whose steps are all ticked and that has a Result. */
export function readTasks(dir) {
  const tasks = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return tasks; }
  for (const name of names.sort()) {
    if (!name.endsWith(".md") || name.startsWith("_") || name.startsWith(".")) continue;
    try {
      const p = path.join(dir, name);
      if (!fs.statSync(p).isFile()) continue;
      const text = readHead(p, 16 * 1024);
      const title = /^#\s+(.+)$/m.exec(text)?.[1] ?? name.replace(/\.md$/, "");
      const boxes = [...text.matchAll(/^\s*[-*]\s+\[([ xX])\]/gm)];
      const finished = boxes.length > 0 && boxes.every((b) => b[1] !== " ") && /^##\s+(?:Result|\u0627\u0644\u0646\u062a\u064a\u062c\u0629)\b/m.test(text);
      if (!finished) tasks.push(clip(title, 120));
    } catch { /* unreadable file: skip */ }
  }
  return tasks;
}

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 2) return "just now";
  if (m < 120) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
};

/** The text of the context from what was collected so far (`parts`), within `max` characters; the handoff is cut last. */
export function format(parts, max = MAX_CHARS) {
  const s = [];
  s.push(`lanedeck: this project has a .lanedeck/ folder (session start: ${parts.source || "startup"}). Below is its state, rebuilt from git and .lanedeck/, then the handoff left by the previous session. Follow .lanedeck/PROTOCOL.md.`);
  s.push("", "## State");
  if (parts.branch) s.push(`Branch: ${clip(parts.branch, 100)}`);
  if (parts.commits?.length) { s.push(`Last ${parts.commits.length} commits:`); for (const c of parts.commits) s.push(`- ${clip(c)}`); }
  if (parts.changes) {
    const { total, names } = parts.changes;
    s.push(total ? `Uncommitted: ${total} file${total === 1 ? "" : "s"}` : "Uncommitted: none");
    for (const n of names) s.push(`- ${clip(n, 120)}`);
    if (total > names.length) s.push(`- ... and ${total - names.length} more`);
  }
  if (parts.map) {
    s.push(`Map now: ${parts.map.now || "(no > now: line)"}`);
    const items = parts.map.items.slice(0, LIST_MAX);
    if (items.length) { s.push("Marked now/next in map.md:"); for (const i of items) s.push(`- [${i.state}] ${i.label}`); }
    if (parts.map.items.length > items.length) s.push(`- ... and ${parts.map.items.length - items.length} more`);
  }
  if (parts.tasks?.length) {
    s.push("Open inbox tasks:");
    for (const t of parts.tasks.slice(0, LIST_MAX)) s.push(`- ${t}`);
    if (parts.tasks.length > LIST_MAX) s.push(`- ... and ${parts.tasks.length - LIST_MAX} more`);
  }
  const head = s.join("\n");
  const h = parts.handoff;
  if (!h) return `${head}\n\n## Handoff\nNo .lanedeck/handoff.md yet. Before this session gets big, run /lanedeck:handoff.\n`;
  const title = `## Handoff (.lanedeck/handoff.md, file written ${h.age})`;
  const room = max - head.length - title.length - 4;
  let body = h.text.trim();
  if (body.length > room) {
    const note = `\n[handoff.md cut here: ${body.length} characters in all; read the file for the rest]`;
    const keep = Math.max(0, room - note.length);
    const cut = body.slice(0, keep);
    body = (keep > 200 ? cut.slice(0, Math.max(cut.lastIndexOf("\n"), keep - 200)) : "") + note;
  }
  return `${head}\n\n${title}\n${body}\n`.slice(0, max);
}

/** The context text for a session starting in `cwd`; "" outside a lanedeck project. `source` is the hook's startup / resume / clear / compact. */
export async function buildContext(cwd, { source = "startup", now = Date.now(), deadline = DEADLINE_MS, gitTimeout = GIT_TIMEOUT_MS } = {}) {
  const root = findProject(cwd);
  if (!root) return "";
  const parts = { source: /^[a-z]{1,20}$/.test(String(source)) ? source : "startup" };
  const dir = path.join(root, ".lanedeck");
  const sync = (fn) => { try { fn(); } catch { /* keep what we have */ } };
  sync(() => { parts.map = readMap(readHead(path.join(dir, "map.md"))); });
  sync(() => { parts.tasks = readTasks(path.join(dir, "inbox")); });
  sync(() => {
    const p = path.join(dir, "handoff.md");
    if (fs.statSync(p).isFile()) { const text = readHead(p); if (text.trim()) parts.handoff = { text, age: ago(now - fs.statSync(p).mtimeMs) }; }
  });
  const gitWork = Promise.all([
    git(root, ["branch", "--show-current"], gitTimeout).then((o) => { parts.branch = o.trim(); }),
    git(root, ["log", `-${COMMITS}`, "--format=%h %s"], gitTimeout).then((o) => { parts.commits = o.split("\n").filter(Boolean); }),
    git(root, ["status", "--porcelain"], gitTimeout).then((o) => {
      const rows = o.split("\n").filter(Boolean);
      parts.changes = { total: rows.length, names: rows.slice(0, LIST_MAX).map((r) => r.trim()) };
    }),
  ]);
  let timer;
  await Promise.race([gitWork, new Promise((r) => { timer = setTimeout(r, deadline); })]);
  clearTimeout(timer);
  if (!parts.branch && parts.commits?.length) { const sha = parts.commits[0].split(" ")[0]; parts.branch = `(detached at ${sha})`; }
  return format(parts);
}
