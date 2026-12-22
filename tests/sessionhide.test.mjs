// The Agents board's hidden and archived sessions (src/lib/sessionHide.mjs) and the hide / show-again list it writes
// (server/hiddenagents.mjs). Pure, plus one temp file.
//   node --test tests/sessionhide.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardVisible, familyIds } from "../src/lib/sessionHide.mjs";
import { changeHidden, hiddenIds } from "../server/hiddenagents.mjs";

const S = (id, more = {}) => ({ id, kind: "session", ...more });
const K = (id, session, more = {}) => ({ id, session, ...more });
const sessions = [S("live"), S("arch", { desktopArchived: true }), S("hid"), S("both", { desktopArchived: true })];
const agents = [K("k1", "live"), K("k2", "arch"), K("k3", "hid"), K("k4", "both"), K("k5", "live"), K("k6", "gone")];
const ids = (xs) => xs.map((x) => x.id);

test("board filter: archived in Desktop and hidden in lanedeck are off, with their subagents; the toggle counts them", () => {
  const v = boardVisible(sessions, agents, { hidden: new Set(["hid", "both", "k5"]) });
  assert.deepEqual(ids(v.sessions), ["live"]);
  assert.deepEqual(ids(v.agents), ["k1", "k6"], "a subagent hidden on its own stays hidden; one of an unlisted session stays");
  assert.equal(v.count, 3);
  assert.deepEqual(Object.fromEntries(v.marks), { arch: { archived: true, deleted: false, hidden: false }, hid: { archived: false, deleted: false, hidden: true }, both: { archived: true, deleted: false, hidden: true } });
});

test("board filter: \"Show archived\" puts them back (marked), the option off keeps archived ones on the board", () => {
  const hidden = new Set(["hid", "k3"]); // the table's Hide: the session and its subagent
  const shown = boardVisible(sessions, agents, { hidden, show: true });
  assert.deepEqual(ids(shown.sessions), ids(sessions));
  assert.deepEqual(ids(shown.agents), ["k1", "k2", "k3", "k4", "k5", "k6"], "a subagent that was off with its session comes back with it");
  assert.equal(shown.count, 3, "the toggle still says how many");
  const off = boardVisible(sessions, agents, { hidden: new Set(), hideArchived: false });
  assert.deepEqual(ids(off.sessions), ids(sessions));
  assert.equal(off.count, 0);
  assert.equal(off.marks.get("arch").archived, true, "still marked: the badge says it is archived");
  assert.deepEqual(ids(boardVisible(sessions, agents, { hidden: new Set(["hid"]), hideArchived: false }).sessions), ["live", "arch", "both"]);
  assert.deepEqual(boardVisible([], [], { hidden: new Set() }), { sessions: [], agents: [], count: 0, marks: new Map() });
});

test("board filter: a session deleted in Desktop is off like an archived one, with its own mark", () => {
  const list = [S("live"), S("del", { desktopDeleted: true }), S("both", { desktopDeleted: true, desktopArchived: true })];
  const kids = [K("k1", "del"), K("k2", "live")];
  const v = boardVisible(list, kids, { hidden: new Set() });
  assert.deepEqual([ids(v.sessions), ids(v.agents), v.count], [["live"], ["k2"], 2]);
  assert.deepEqual(v.marks.get("del"), { archived: false, deleted: true, hidden: false });
  assert.deepEqual(v.marks.get("both"), { archived: true, deleted: false, hidden: false }, "archived wins: it still has a record");
  assert.deepEqual(ids(boardVisible(list, kids, { hidden: new Set(), show: true }).sessions), ["live", "del", "both"]);
  assert.deepEqual(ids(boardVisible(list, kids, { hidden: new Set(), hideArchived: false }).sessions), ["live", "del", "both"], "the Settings option covers both");
});

test("hide / show again: the session and every subagent it started, in lanedeck's own list, reversible", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ld-hide-")), "hidden-agents.json");
  assert.deepEqual(familyIds("hid", agents), ["hid", "k3"]);
  changeHidden("hide", familyIds("hid", agents), { file });
  assert.deepEqual(hiddenIds(file).sort(), ["hid", "k3"]);
  const v = boardVisible(sessions, agents, { hidden: new Set(hiddenIds(file)), hideArchived: false });
  assert.deepEqual(ids(v.sessions), ["live", "arch", "both"]);
  changeHidden("unhide", familyIds("hid", agents), { file });
  assert.deepEqual(hiddenIds(file), []);
  assert.deepEqual(ids(boardVisible(sessions, agents, { hidden: new Set(hiddenIds(file)), hideArchived: false }).sessions), ids(sessions));
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
