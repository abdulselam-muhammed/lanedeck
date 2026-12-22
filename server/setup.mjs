// "Set up lanedeck in this project": the only code that WRITES into a project repo. Everything it may write is listed here:
//   .lanedeck/PROTOCOL.md, .lanedeck/inbox/00-setup.md, up to two lines in .gitignore (inbox/, and handoff.md unless the project's handoffInGit is true), the marker block in AGENTS.md / CLAUDE.md, a new CLAUDE.md holding only `@AGENTS.md` (the New session run),
// and the move of the finished 00-setup.md into inbox/_archive/. Nothing is ever overwritten; every path is built from a fixed
// name under the project's repoPath (taken from the config, never from the request). The folder itself is untrusted (a cloned
// repo can ship symlinks and junctions): every read and write goes through server/safepath.mjs, which refuses a symlinked
// component and a real path outside the real repoPath.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.mjs";
import { PROTOCOL_DIR } from "./protocol.mjs";
import { hasOpenQuestions } from "./archive.mjs";
import { appendPlain, createPlain, lexists as exists, mkdirSafe, readPlain, realRoot, safePath, unsafeReason } from "./safepath.mjs";
import { defaultContentLanguages } from "./i18n/content.mjs";

const TEMPLATES = path.join(ROOT, "templates");
export const IGNORE_LINE = `${PROTOCOL_DIR}/inbox/`;
export const HANDOFF_IGNORE_LINE = `${PROTOCOL_DIR}/handoff.md`;
export const BLOCK_START = "<!-- lanedeck:start -->";
export const BLOCK_END = "<!-- lanedeck:end -->";
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

const tpl = (name) => fs.readFileSync(path.join(TEMPLATES, name), "utf8").replace(/\r\n?/g, "\n");
const langName = (lang) => (lang === "ar" ? "Arabic" : "English");

/** The full English prompt for "any AI", with the project's content languages filled in (the project's list, else English plus the interface language). */
export const anyPrompt = (lang, languages = null) => {
  const codes = languages && languages.length ? languages : defaultContentLanguages(lang);
  return tpl("setup-prompt.txt").trim().replace("{{LANGS}}", codes.map(langName).join(" and ")).replace("{{CODES}}", codes.join(", "));
};
export const pluginPrompt = "/lanedeck:init";
export const setupFile = (lang, languages = null) => tpl(lang === "ar" ? "00-setup.ar.md" : "00-setup.en.md").replace("{{PROMPT}}", () => anyPrompt(lang, languages));
export const instructionBlock = () => tpl("AGENTS-block.md");

/** The REAL path of the project folder, or throws. */
function repoRoot(repoPath) {
  if (!repoPath) throw Object.assign(new Error("this project has no local folder"), { status: 400 });
  const root = path.resolve(repoPath);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw Object.assign(new Error("the project folder does not exist"), { status: 400 });
  return realRoot(root);
}
const formsOf = (line) => [line, line.replace(/\/$/, "")].flatMap((l) => [l, "/" + l]);
const hasLine = (text, line) => { const forms = formsOf(line); return text.split(/\r?\n/).some((l) => forms.includes(l.trim())); };
const hasIgnoreLine = (text) => hasLine(text, IGNORE_LINE);
const notPlain = (name) => Object.assign(new Error(`${name} is not a regular file`), { status: 400 });

/** What setup would do, without writing anything. A symlinked target is reported (`symlink` / `unsafe`) and never read. */
export function setupStatus(repoPath, lang, languages = null, { handoffInGit = false } = {}) {
  const root = repoRoot(repoPath);
  const at = (...rel) => { const why = unsafeReason(root, rel); return { p: why ? null : safePath(root, rel), why }; };
  const has = (x) => !!x.p && exists(x.p);
  const dir = at(PROTOCOL_DIR);
  const gi = at(".gitignore");
  const giText = gi.p ? readPlain(gi.p) : null;
  return {
    exists: exists(path.join(root, PROTOCOL_DIR)),
    unsafe: dir.why || at(PROTOCOL_DIR, "inbox").why || at(PROTOCOL_DIR, "inbox", "_archive").why,
    files: {
      protocol: has(at(PROTOCOL_DIR, "PROTOCOL.md")),
      setup: has(at(PROTOCOL_DIR, "inbox", "00-setup.md")) || has(at(PROTOCOL_DIR, "inbox", "_archive", "00-setup.md")),
    },
    gitignore: { exists: giText != null, hasLine: giText != null && hasIgnoreLine(giText), line: IGNORE_LINE, symlink: !!gi.why, handoff: handoffInGit ? null : { line: HANDOFF_IGNORE_LINE, hasLine: giText != null && hasLine(giText, HANDOFF_IGNORE_LINE) } },
    instructions: INSTRUCTION_FILES.map((name) => {
      const x = at(name);
      const t = x.p ? readPlain(x.p) : null;
      // importsAgents: a CLAUDE.md line `@AGENTS.md` (Claude Code's import), so AGENTS.md's block counts for it
      return { name, exists: t != null, hasBlock: t != null && t.includes(BLOCK_START), importsAgents: t != null && /^[ \t]*@(\.\/)?AGENTS\.md[ \t]*$/m.test(t), symlink: !!x.why };
    }),
    block: instructionBlock(),
    prompts: { plugin: pluginPrompt, any: anyPrompt(lang, languages) },
  };
}

/** Write the starting files. Idempotent: an existing file is reported, never replaced. Refuses a symlink or junction anywhere on the way. */
export function doSetup(repoPath, lang, { gitignore = true, languages = null, handoffInGit = false } = {}) {
  const root = repoRoot(repoPath);
  const created = [], existed = [];
  mkdirSafe(root, [PROTOCOL_DIR, "inbox"]);
  const put = (rel, text) => {
    const p = safePath(root, [PROTOCOL_DIR, ...rel]);
    const shown = [PROTOCOL_DIR, ...rel].join("/");
    if (exists(p)) return existed.push(shown);
    createPlain(p, text);
    created.push(shown);
  };
  put(["PROTOCOL.md"], tpl("PROTOCOL.md"));
  // a setup file that was already archived is not recreated
  if (exists(safePath(root, [PROTOCOL_DIR, "inbox", "_archive", "00-setup.md"]))) existed.push(`${PROTOCOL_DIR}/inbox/_archive/00-setup.md`);
  else put(["inbox", "00-setup.md"], setupFile(lang, languages));
  let ignore = "skipped";
  if (gitignore) {
    const gi = safePath(root, [".gitignore"]);
    const wanted = handoffInGit ? [IGNORE_LINE] : [IGNORE_LINE, HANDOFF_IGNORE_LINE]; // the handoff stays local unless the project opts in
    if (!exists(gi)) { createPlain(gi, wanted.join("\n") + "\n"); ignore = "added"; }
    else {
      const text = readPlain(gi);
      if (text == null) throw notPlain(".gitignore");
      const missing = wanted.filter((l) => !hasLine(text, l));
      if (!missing.length) ignore = "present";
      else { appendPlain(gi, (text && !text.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n"); ignore = "added"; }
    }
  }
  return { created, existed, gitignore: ignore };
}

/**
 * Append the marker block to the chosen files (AGENTS.md / CLAUDE.md). A file that already has it is left alone. A missing file is
 * created only when `create` names it: true means AGENTS.md (the Setup page), or a file name ("CLAUDE.md": the New session run).
 */
export function addInstructions(repoPath, files, { create = false } = {}) {
  const root = repoRoot(repoPath);
  const block = instructionBlock();
  const out = { written: [], already: [], created: [], missing: [] };
  for (const name of [...new Set(files)]) {
    if (!INSTRUCTION_FILES.includes(name)) throw Object.assign(new Error(`not an instruction file: ${name}`), { status: 400 });
    const p = safePath(root, [name]);
    if (exists(p)) {
      const t = readPlain(p);
      if (t == null) throw notPlain(name);
      if (t.includes(BLOCK_START)) { out.already.push(name); continue; }
      appendPlain(p, (t && !t.endsWith("\n") ? "\n" : "") + (t ? "\n" : "") + block);
      out.written.push(name);
    } else if (create === true ? name === "AGENTS.md" : create === name) {
      createPlain(p, block);
      out.created.push(name);
    } else out.missing.push(name);
  }
  return out;
}

/** The one line of a CLAUDE.md that imports AGENTS.md (Claude Code's documented `@path` import). */
export const AGENTS_IMPORT = "@AGENTS.md";
/**
 * Create a CLAUDE.md that only imports AGENTS.md, so Claude Code reads AGENTS.md even where it does not read it on its own (an
 * older CLI, the AGENTS.md plugin turned off). Never touches an existing CLAUDE.md. -> true when it was created.
 */
export function addAgentsImport(repoPath) {
  const root = repoRoot(repoPath);
  const p = safePath(root, ["CLAUDE.md"]);
  if (exists(p)) return false;
  createPlain(p, AGENTS_IMPORT + "\n");
  return true;
}

/** The `## Steps` checklist of a setup file: every step with its text and whether it is ticked. */
function stepsOf(text) {
  let inSteps = false;
  const out = [];
  for (const l of String(text).replace(/\r\n?/g, "\n").split("\n")) {
    if (/^#{1,6}\s/.test(l)) { inSteps = /^##\s+(?:\u0627\u0644\u062e\u0637\u0648\u0627\u062a|Steps)\s*$/i.test(l.trim()); continue; }
    const m = inSteps && l.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (m) out.push({ done: m[1] !== " ", text: m[2] });
  }
  return out;
}
/** The AI's step: the one that names the files it writes. The human's "send the prompt" step and a legacy "review the map" step are not it. */
const SETUP_QUIET_MS = 10 * 60 * 1000;
const isAiStep = (s) => /\b(?:project|map)\.md\b/i.test(s.text);

/**
 * Move inbox/00-setup.md to inbox/_archive/ with its steps ticked. Only this one file is ever moved. Returns true when it moved.
 * `repoPath`: when the inbox is the project's own `.lanedeck/inbox`, every component from the repo down is checked. Any other
 * inbox (an explicit inboxDir from the config) is trusted as a folder, and only what lies below it is checked.
 */
export function archiveSetupFile(inboxDir, repoPath) {
  try {
    let root, pre;
    if (repoPath && path.resolve(inboxDir) === path.resolve(repoPath, PROTOCOL_DIR, "inbox")) { root = repoRoot(repoPath); pre = [PROTOCOL_DIR, "inbox"]; }
    else { root = realRoot(inboxDir); pre = []; }
    const src = safePath(root, [...pre, "00-setup.md"]);
    const text = readPlain(src);
    if (text == null) return false;
    mkdirSafe(root, [...pre, "_archive"]);
    let dest = safePath(root, [...pre, "_archive", "00-setup.md"]);
    if (exists(dest)) dest = safePath(root, [...pre, "_archive", `00-setup-${Date.now()}.md`]);
    let inSteps = false;
    const ticked = text.split(/(\r?\n)/).map((l) => {
      if (/^#{1,6}\s/.test(l)) inSteps = /^##\s+(?:\u0627\u0644\u062e\u0637\u0648\u0627\u062a|Steps)\s*$/i.test(l.trim());
      return inSteps ? l.replace(/^(\s*[-*]\s+)\[ \]/, "$1[x]") : l;
    }).join("");
    createPlain(dest, ticked);
    fs.unlinkSync(src);
    return true;
  } catch { return false; }
}

/**
 * The setup file finishes by itself: when project.md and map.md exist in .lanedeck/ and the AI's step in `## Steps` (the one
 * naming project.md / map.md) is ticked. The human has nothing to tick (an old "review the map" step no longer blocks).
 * If the AI forgot to tick its step, it also finishes once both files are at least 10 minutes old. It never archives while a file is missing, and never while it has an unanswered `## Q1 — ...` question (the same rule as
 * the Questions page and the auto-archive: hasOpenQuestions in server/archive.mjs), because `_archive/` is never listed and
 * the question would vanish.
 */
export function archiveSetup(inboxDir, file, repoPath, now = Date.now()) {
  if (!file || !repoPath) return false;
  const ai = stepsOf(file.text).filter(isAiStep);
  const ticked = ai.length > 0 && ai.every((s) => s.done);
  if (hasOpenQuestions(file.text, true)) return false;
  try {
    const root = repoRoot(repoPath);
    let newest = 0;
    for (const f of ["project.md", "map.md"]) {
      const p = safePath(root, [PROTOCOL_DIR, f]);
      if (readPlain(p) == null) return false;
      newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
    // The AI forgot to tick its step: both files exist and have been quiet for a while, so it is not still writing.
    if (!ticked && now - newest < SETUP_QUIET_MS) return false;
  } catch { return false; }
  return archiveSetupFile(inboxDir, repoPath);
}
