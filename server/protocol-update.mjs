// Keeps the agent rules current in a project that was set up with an older lanedeck. Two things are managed, and nothing else:
//   .lanedeck/PROTOCOL.md                      the dashboard's copy of docs/PROTOCOL.md (nobody is meant to edit it)
//   the text from <!-- lanedeck:start --> to <!-- lanedeck:end --> in AGENTS.md / CLAUDE.md (never anything outside the markers)
// A copy that is byte-identical (CRLF read as LF) to a version lanedeck shipped before (server/protocol-hashes.mjs) is replaced by
// itself (the automatic pass: not while the repo is in the middle of a merge / rebase / cherry-pick / revert / bisect, and not when the
// project has autoUpdateRules: false). Any other difference means the user edited it: it is only reported (`edited`), and replaced when
// the user presses "Update" and confirms (old PROTOCOL.md kept as .lanedeck/_PROTOCOL.previous.md, an old block appended to
// .lanedeck/_rules.previous.md). Content carrying a HIGHER rules revision (<!-- lanedeck rules: N -->; no marker = 1) was written by a
// newer lanedeck and is never replaced. BUMP THE REVISION in templates/PROTOCOL.md and templates/AGENTS-block.md whenever their text
// changes. A write that fails is remembered per file (mtime + size + time) so the automatic pass does not retry until the file changes, or once after an hour.
// Every read and write goes through server/safepath.mjs.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ROOT } from "./config.mjs";
import { PROTOCOL_DIR } from "./protocol.mjs";
import { BLOCK_END, BLOCK_START, INSTRUCTION_FILES, instructionBlock } from "./setup.mjs";
import { SHIPPED_BLOCK, SHIPPED_PROTOCOL } from "./protocol-hashes.mjs";
import { appendPlain, createPlain, lexists, mkdirSafe, readPlain, realRoot, replacePlain, safePath, unsafeReason } from "./safepath.mjs";

export const PREVIOUS_PROTOCOL = "_PROTOCOL.previous.md";
export const PREVIOUS_RULES = "_rules.previous.md";
const lf = (s) => String(s).replace(/\r\n?/g, "\n");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const currentProtocol = () => lf(fs.readFileSync(path.join(ROOT, "templates", "PROTOCOL.md"), "utf8"));
const currentBlock = () => lf(instructionBlock()).trimEnd();

/** The rules revision of a PROTOCOL.md (first line, or second after the protocol marker) or of a block (the line after the start marker). No marker: 1. */
const REV = /^<!-- lanedeck rules: (\d+) -->/;
const PROTO_MARK = /^<!-- lanedeck protocol: [0-9]+ -->\n/; // PROTOCOL.md starts with the protocol marker; the rules marker is its second line
export const protocolRevision = (text) => Number(REV.exec(lf(text).replace(PROTO_MARK, ""))?.[1] ?? 1);
export const blockRevision = (text) => { const t = lf(text); return t.startsWith(BLOCK_START) ? Number(REV.exec(t.slice(BLOCK_START.length).replace(/^[ \t]*\n/, ""))?.[1] ?? 1) : 1; };

/** [start, end) of the marker block in `text` (markers included), or null when the markers are missing or out of order. */
function blockSpan(text) {
  const a = text.indexOf(BLOCK_START);
  const b = a < 0 ? -1 : text.indexOf(BLOCK_END, a + BLOCK_START.length);
  return b < 0 ? null : [a, b + BLOCK_END.length];
}
const rootOf = (repoPath) => { try { return repoPath && fs.statSync(repoPath).isDirectory() ? realRoot(repoPath) : null; } catch { return null; } };
const readAt = (root, rel) => (unsafeReason(root, rel) ? null : readPlain(safePath(root, rel)));

/** "current" | "old" (a version lanedeck shipped) | "newer" (written by a newer lanedeck) | "edited". `have` and `want` are LF text. */
function classify(have, want, hashes, revision) {
  if (have === want) return "current";
  if (revision(have) > revision(want)) return "newer";
  return hashes.includes(sha(have)) ? "old" : "edited";
}
const classifyProtocol = (text) => classify(lf(text), currentProtocol(), SHIPPED_PROTOCOL, protocolRevision);
const blockOf = (text) => { const span = blockSpan(text); return span && lf(text.slice(span[0], span[1])).trimEnd(); };
const classifyBlock = (have) => classify(have, currentBlock(), SHIPPED_BLOCK, blockRevision);

/** What differs, per managed file: { protocol: state|null, blocks: [{name, state}] }. */
function inspect(root) {
  const proto = readAt(root, [PROTOCOL_DIR, "PROTOCOL.md"]);
  const blocks = [];
  for (const name of INSTRUCTION_FILES) {
    const t = readAt(root, [name]);
    const have = t == null ? null : blockOf(t);
    if (have != null) blocks.push({ name, state: classifyBlock(have) });
  }
  return { protocol: proto == null ? null : classifyProtocol(proto), blocks };
}

// ---- a write that failed is not retried until the file changes (mtime + size) or an hour has passed, so the watcher does not loop ----
const RETRY_MS = 60 * 60 * 1000;
const failures = new Map(); // full path -> { sig, reason, at }
const sigOf = (p) => { try { const s = fs.lstatSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return "missing"; } };
const reasonOf = (e) => (e?.unsafe ? e.message : `${e?.code || "error"}: the file is read-only, locked or cannot be written`);

/** True while a merge, rebase, cherry-pick, revert or bisect is in progress (the git dir of a worktree is found through `.git`). */
export function gitBusy(root) {
  const g = path.join(root, ".git");
  let st;
  try { st = fs.lstatSync(g); } catch { return false; } // not a git checkout
  let dir = null;
  if (st.isDirectory()) dir = g;
  else if (st.isFile() && st.size < 4096) { const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, "utf8")); if (m) dir = path.resolve(root, m[1].trim()); }
  if (!dir) return true; // a symlinked or unreadable .git: do not touch committed files on our own
  return ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"].some((n) => fs.existsSync(path.join(dir, n)));
}

/**
 * Replace the managed content whose state (read again right before the write) is in `states`. Returns what was written and what failed.
 * `skipFailed`: do not retry a file whose last write failed and which has not changed since (the automatic pass).
 */
function apply(root, states, { skipFailed = false, now = Date.now() } = {}) {
  const done = { protocol: false, blocks: [], errors: [] };
  const attempt = (file, p, fn) => {
    const known = failures.get(p);
    if (skipFailed && known && known.sig === sigOf(p) && now - known.at < RETRY_MS) { done.errors.push({ file, reason: known.reason }); return false; }
    try { fn(); failures.delete(p); return true; } catch (e) {
      const reason = reasonOf(e);
      failures.set(p, { sig: sigOf(p), reason, at: now });
      done.errors.push({ file, reason });
      return false;
    }
  };
  if (unsafeReason(root, [PROTOCOL_DIR, "PROTOCOL.md"]) == null) {
    const p = safePath(root, [PROTOCOL_DIR, "PROTOCOL.md"]);
    const old = readPlain(p);
    const state = old == null ? null : classifyProtocol(old);
    if (state && states.includes(state)) {
      done.protocol = attempt(`${PROTOCOL_DIR}/PROTOCOL.md`, p, () => {
        if (state === "edited") {
          const prev = safePath(root, [PROTOCOL_DIR, PREVIOUS_PROTOCOL]);
          if (lexists(prev)) replacePlain(prev, old); else createPlain(prev, old);
        }
        replacePlain(p, currentProtocol());
      });
    }
  }
  const block = currentBlock();
  for (const name of INSTRUCTION_FILES) {
    if (unsafeReason(root, [name])) continue;
    const p = safePath(root, [name]);
    const t = readPlain(p);
    const span = t == null ? null : blockSpan(t);
    if (!span) continue;
    const have = lf(t.slice(span[0], span[1])).trimEnd();
    const state = classifyBlock(have);
    if (!states.includes(state)) continue;
    const ok = attempt(name, p, () => {
      if (state === "edited") {
        mkdirSafe(root, [PROTOCOL_DIR]);
        const prev = safePath(root, [PROTOCOL_DIR, PREVIOUS_RULES]);
        const entry = `${lexists(prev) ? "\n" : ""}## ${name}, replaced ${new Date().toISOString()}\n\n~~~~\n${have}\n~~~~\n`;
        if (lexists(prev)) appendPlain(prev, entry); else createPlain(prev, entry);
      }
      const nl = t.includes("\r\n") ? "\r\n" : "\n";
      replacePlain(p, t.slice(0, span[0]) + (nl === "\n" ? block : block.replace(/\n/g, nl)) + t.slice(span[1]));
    });
    if (ok) done.blocks.push(name);
  }
  return done;
}

/**
 * Called on every snapshot of a protocol-mode project. Untouched older copies are replaced here (unless `auto` is false or the repo
 * is mid merge/rebase/...); the rest is reported as { protocol: bool, blocks: [file names], edited: bool, errors: [{file, reason}] }
 * (what is still out of date, whether pressing Update overwrites an edit, and what could not be written). Content from a newer
 * lanedeck is not reported. Never throws: a folder that cannot be read safely simply reports nothing.
 */
export function protocolUpdate(repoPath, { auto = true, now = Date.now() } = {}) {
  const none = { protocol: false, blocks: [], edited: false, errors: [] };
  try {
    const root = rootOf(repoPath);
    if (!root) return none;
    let found = inspect(root);
    let errors = [];
    if (auto && (found.protocol === "old" || found.blocks.some((b) => b.state === "old")) && !gitBusy(root)) {
      errors = apply(root, ["old"], { skipFailed: true, now }).errors;
      found = inspect(root);
    }
    const out = (s) => s === "old" || s === "edited";
    return {
      protocol: out(found.protocol),
      blocks: found.blocks.filter((b) => out(b.state)).map((b) => b.name),
      edited: found.protocol === "edited" || found.blocks.some((b) => b.state === "edited"),
      errors,
    };
  } catch { return none; }
}

/**
 * POST /api/p/:id/setup/protocol: the user pressed "Update". Replaces everything still out of date. Edited content is only replaced
 * with `confirmEdited` (else this throws 409 { code: "edited" }); the old text is kept (see the top of this file). A failed write throws 500.
 */
export function updateProtocol(repoPath, { confirmEdited = false } = {}) {
  const root = rootOf(repoPath);
  if (!root) throw Object.assign(new Error("the project folder does not exist"), { status: 400 });
  const found = inspect(root);
  if (!confirmEdited && (found.protocol === "edited" || found.blocks.some((b) => b.state === "edited"))) throw Object.assign(new Error("these files were edited: confirm to replace them"), { status: 409, code: "edited" });
  const done = apply(root, confirmEdited ? ["old", "edited"] : ["old"]);
  if (done.errors.length) throw Object.assign(new Error(`could not update ${done.errors.map((e) => `${e.file} (${e.reason})`).join(", ")}`), { status: 500 });
  return { protocol: done.protocol, blocks: done.blocks };
}
