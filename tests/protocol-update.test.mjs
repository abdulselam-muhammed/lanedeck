// Keeping the agent rules current: an untouched old copy is refreshed by itself, an edited one only on "Update" (confirmed, with a backup),
// the AGENTS/CLAUDE block is replaced between its markers and nothing else is touched.
//   node --test tests/protocol-update.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { protocolUpdate, updateProtocol, gitBusy, PREVIOUS_PROTOCOL, PREVIOUS_RULES } from "../server/protocol-update.mjs";
import { doSetup, instructionBlock } from "../server/setup.mjs";
import { SHIPPED_PROTOCOL, SHIPPED_BLOCK } from "../server/protocol-hashes.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-rules-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const repo = () => { const r = path.join(tmp, `r${++n}`); fs.mkdirSync(r); return r; };
const ROOT = path.resolve(import.meta.dirname, "..");
const lf = (s) => s.replace(/\r\n/g, "\n");
const crlf = (s) => lf(s).replace(/\n/g, "\r\n");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const cur = lf(fs.readFileSync(path.join(ROOT, "templates", "PROTOCOL.md"), "utf8"));
const blockText = () => lf(instructionBlock()).trimEnd();
/** The text of a shipped version, read from git history (skipped when this is not a full clone). */
function oldProtocol() {
  try {
    for (const c of execFileSync("git", ["log", "--format=%H", "HEAD", "--", "templates/PROTOCOL.md"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean)) {
      const t = lf(execFileSync("git", ["show", `${c}:templates/PROTOCOL.md`], { cwd: ROOT, encoding: "utf8" }));
      if (t !== cur) return t;
    }
  } catch { /* no git */ }
  return null;
}
const OLD_BLOCK = "<!-- lanedeck:start -->\nold rules\n<!-- lanedeck:end -->";
const P = (r) => path.join(r, ".lanedeck", "PROTOCOL.md");
const NONE = { protocol: false, blocks: [], edited: false, errors: [] };

test("the shipped hash lists are not empty", () => { assert.ok(SHIPPED_PROTOCOL.length >= 1 && SHIPPED_BLOCK.length >= 1); });

test("the shipped lists contain the current PROTOCOL.md and block (run: node scripts/protocol-hashes.mjs > server/protocol-hashes.mjs)", () => {
  assert.ok(SHIPPED_PROTOCOL.includes(sha(cur)), "templates/PROTOCOL.md changed: regenerate server/protocol-hashes.mjs");
  assert.ok(SHIPPED_BLOCK.includes(sha(blockText())), "templates/AGENTS-block.md changed: regenerate server/protocol-hashes.mjs");
});

test("an unchanged old PROTOCOL.md is upgraded automatically", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(P(r), crlf(old)); // CRLF checkout of the same text
  assert.ok(fs.readFileSync(P(r), "utf8").includes("\r\n"));
  assert.deepEqual(protocolUpdate(r), NONE);
  assert.equal(lf(fs.readFileSync(P(r), "utf8")), cur);
  assert.ok(!fs.existsSync(path.join(r, ".lanedeck", PREVIOUS_PROTOCOL)));
  assert.deepEqual(fs.readdirSync(path.join(r, ".lanedeck")).filter((f) => f.endsWith(".tmp")), []);
});

test("an edited PROTOCOL.md is not overwritten, Update needs confirmEdited (409 otherwise) and keeps the backup", () => {
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(P(r), cur + "\nMy own rule.\n");
  assert.deepEqual(protocolUpdate(r), { protocol: true, blocks: [], edited: true, errors: [] });
  assert.ok(fs.readFileSync(P(r), "utf8").includes("My own rule."));
  assert.throws(() => updateProtocol(r), (e) => e.status === 409 && e.code === "edited");
  assert.ok(fs.readFileSync(P(r), "utf8").includes("My own rule."));
  assert.deepEqual(updateProtocol(r, { confirmEdited: true }), { protocol: true, blocks: [] });
  assert.equal(lf(fs.readFileSync(P(r), "utf8")), cur);
  assert.ok(fs.readFileSync(path.join(r, ".lanedeck", PREVIOUS_PROTOCOL), "utf8").includes("My own rule."));
  assert.deepEqual(protocolUpdate(r), NONE);
});

test("a block between the markers is replaced after a confirmed Update, with a backup; text outside the markers is untouched", () => {
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(path.join(r, "AGENTS.md"), `# Mine\nbefore\n\n${OLD_BLOCK}\n\nafter\n`);
  assert.deepEqual(protocolUpdate(r), { protocol: false, blocks: ["AGENTS.md"], edited: true, errors: [] });
  assert.throws(() => updateProtocol(r), (e) => e.code === "edited");
  assert.ok(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8").includes("old rules"));
  assert.deepEqual(updateProtocol(r, { confirmEdited: true }), { protocol: false, blocks: ["AGENTS.md"] });
  assert.equal(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8"), `# Mine\nbefore\n\n${blockText()}\n\nafter\n`);
  const kept = fs.readFileSync(path.join(r, ".lanedeck", PREVIOUS_RULES), "utf8");
  assert.ok(kept.includes("old rules") && kept.includes("AGENTS.md"), "the edited block is kept");
  assert.deepEqual(protocolUpdate(r).blocks, []);
});

test("a block that is already current is not reported or rewritten (LF and CRLF files)", () => {
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(path.join(r, "CLAUDE.md"), `x\n${blockText()}\ny\n`);
  fs.writeFileSync(path.join(r, "AGENTS.md"), crlf(`x\n${blockText()}\ny\n`));
  assert.ok(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8").includes("\r\n"));
  assert.deepEqual(protocolUpdate(r).blocks, []);
  assert.ok(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8").includes("\r\n"), "left untouched");
});

test("a file without markers is left alone", () => {
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(path.join(r, "AGENTS.md"), "no markers here, lanedeck:start only half\n<!-- lanedeck:start -->\n");
  const before = fs.readFileSync(path.join(r, "AGENTS.md"), "utf8");
  assert.deepEqual(protocolUpdate(r).blocks, []);
  updateProtocol(r, { confirmEdited: true });
  assert.equal(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8"), before);
});

test("a symlinked PROTOCOL.md is never written", (t) => {
  const r = repo(); doSetup(r, "en");
  const victim = path.join(tmp, `victim${n}.md`); fs.writeFileSync(victim, "keep\n");
  fs.rmSync(P(r));
  try { fs.symlinkSync(victim, P(r), "file"); } catch { return t.skip("symlinks need Developer Mode on Windows"); }
  protocolUpdate(r);
  try { updateProtocol(r, { confirmEdited: true }); } catch { /* refused */ }
  assert.equal(fs.readFileSync(victim, "utf8"), "keep\n");
});

test("content from a newer lanedeck (higher rules revision) is never replaced or offered", () => {
  const r = repo(); doSetup(r, "en");
  const newerProto = cur.replace(/<!-- lanedeck rules: \d+ -->/, "<!-- lanedeck rules: 99 -->") + "\nfuture rule\n";
  const newerBlock = blockText().replace(/<!-- lanedeck rules: \d+ -->/, "<!-- lanedeck rules: 99 -->");
  assert.ok(newerProto.includes("rules: 99") && newerBlock.includes("rules: 99"));
  fs.writeFileSync(P(r), newerProto);
  fs.writeFileSync(path.join(r, "AGENTS.md"), `a\n${newerBlock}\nb\n`);
  assert.deepEqual(protocolUpdate(r), NONE);
  assert.deepEqual(updateProtocol(r, { confirmEdited: true }), { protocol: false, blocks: [] });
  assert.equal(fs.readFileSync(P(r), "utf8"), newerProto);
  assert.ok(fs.readFileSync(path.join(r, "AGENTS.md"), "utf8").includes("rules: 99"));
});

test("the automatic pass waits while git is merging, rebasing, cherry-picking, reverting or bisecting; the button still works", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"]) {
    const r = repo(); doSetup(r, "en");
    fs.mkdirSync(path.join(r, ".git"));
    fs.writeFileSync(P(r), old);
    const m = path.join(r, ".git", marker);
    if (marker.startsWith("rebase")) fs.mkdirSync(m); else fs.writeFileSync(m, "x");
    assert.equal(gitBusy(fs.realpathSync(r)), true, marker);
    assert.equal(protocolUpdate(r).protocol, true, marker);
    assert.equal(lf(fs.readFileSync(P(r), "utf8")), old, marker);
    assert.deepEqual(updateProtocol(r), { protocol: true, blocks: [] });
  }
});

test("a worktree (.git is a file) is checked in its own git dir", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  const r = repo(); doSetup(r, "en");
  const gd = path.join(tmp, `gd${n}`); fs.mkdirSync(gd);
  fs.writeFileSync(path.join(r, ".git"), `gitdir: ${gd}\n`);
  fs.writeFileSync(P(r), old);
  fs.writeFileSync(path.join(gd, "MERGE_HEAD"), "x");
  assert.equal(protocolUpdate(r).protocol, true);
  fs.rmSync(path.join(gd, "MERGE_HEAD"));
  assert.equal(protocolUpdate(r).protocol, false);
  assert.equal(lf(fs.readFileSync(P(r), "utf8")), cur);
});

test("autoUpdateRules off: an old copy is left alone and still reported; the button updates it", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(P(r), old);
  assert.equal(protocolUpdate(r, { auto: false }).protocol, true);
  assert.equal(lf(fs.readFileSync(P(r), "utf8")), old);
  assert.deepEqual(updateProtocol(r), { protocol: true, blocks: [] });
  assert.equal(lf(fs.readFileSync(P(r), "utf8")), cur);
});

test("a failed write is reported, not retried until the file changes, and leaves no temp file", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(P(r), old);
  const real = fs.renameSync; let calls = 0;
  fs.renameSync = () => { calls++; throw Object.assign(new Error("EPERM: denied"), { code: "EPERM" }); };
  try {
    const first = protocolUpdate(r);
    assert.equal(first.protocol, true);
    assert.equal(first.errors.length, 1);
    assert.match(first.errors[0].reason, /EPERM/);
    protocolUpdate(r); protocolUpdate(r);
    assert.equal(calls, 1, "not retried while the file is unchanged");
    assert.throws(() => updateProtocol(r), (e) => e.status === 500 && /EPERM/.test(e.message));
    assert.equal(calls, 2, "the button always retries");
    assert.deepEqual(fs.readdirSync(path.join(r, ".lanedeck")).filter((f) => f.endsWith(".tmp")), []);
    fs.utimesSync(P(r), new Date(), new Date(Date.now() + 5000)); // the file changed
    protocolUpdate(r);
    assert.equal(calls, 3, "retried after the file changed");
  } finally { fs.renameSync = real; }
  assert.equal(protocolUpdate(r).errors.length, 1, "still remembered: the file has not changed since the failure");
  assert.deepEqual(updateProtocol(r), { protocol: true, blocks: [] }); // the button retries, and succeeds now
  assert.deepEqual(protocolUpdate(r), NONE);
});

test("a failed write gets one automatic retry after an hour, not more often", (t) => {
  const old = oldProtocol();
  if (!old) return t.skip("needs git history");
  const r = repo(); doSetup(r, "en");
  fs.writeFileSync(P(r), old);
  const real = fs.renameSync; let calls = 0;
  fs.renameSync = () => { calls++; throw Object.assign(new Error("EPERM: denied"), { code: "EPERM" }); };
  const t0 = Date.now(), H = 60 * 60 * 1000;
  try {
    assert.equal(protocolUpdate(r, { now: t0 }).errors.length, 1);
    assert.equal(calls, 1);
    assert.equal(protocolUpdate(r, { now: t0 + H - 1000 }).errors.length, 1, "the notice keeps the error");
    assert.equal(calls, 1, "not retried within the hour");
    assert.equal(protocolUpdate(r, { now: t0 + H + 1000 }).errors.length, 1);
    assert.equal(calls, 2, "retried once after the hour");
    protocolUpdate(r, { now: t0 + H + 2000 });
    assert.equal(calls, 2, "the next retry waits another hour");
  } finally { fs.renameSync = real; }
  protocolUpdate(r, { now: t0 + 3 * H });
  assert.deepEqual(protocolUpdate(r, { now: t0 + 3 * H }), NONE);
});
