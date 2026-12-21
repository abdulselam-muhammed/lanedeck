// The lane layout of the Git graph (server/git/layout.mjs): pure, so the shapes are checked directly.
//   node --test tests/git-layout.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutGraph } from "../server/git/layout.mjs";

const c = (sha, ...parents) => ({ sha, parents });
const kinds = (row) => row.edges.map((e) => `${e.kind}:${e.fromLane}>${e.toLane}`).sort();

test("linear history stays in lane 0, one colour", () => {
  const { rows, maxLanes } = layoutGraph([c("c", "b"), c("b", "a"), c("a")]);
  assert.equal(maxLanes, 1);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0]);
  assert.equal(new Set(rows.map((r) => r.color)).size, 1);
  assert.deepEqual(rows.map((r) => r.incoming), [false, true, true]);
  assert.deepEqual(kinds(rows[0]), ["straight:0>0"]);
  assert.deepEqual(kinds(rows[2]), []); // the root ends the line
});

test("branch and merge: the second parent opens lane 1; the first parent's line joins it at the fork", () => {
  // m merges f (feature) into main; both come from a
  const { rows, maxLanes } = layoutGraph([c("m", "b", "f"), c("f", "a"), c("b", "a"), c("a")]);
  assert.equal(maxLanes, 2);
  assert.deepEqual(kinds(rows[0]), ["merge:0>1", "straight:0>0"]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0, 1]);
  assert.deepEqual(kinds(rows[1]), ["straight:0>0", "straight:1>1"]);
  assert.notEqual(rows[1].color, rows[0].color);
  // b's parent `a` is already waited for by lane 1: b's line bends into it and lane 0 is free
  assert.deepEqual(kinds(rows[2]), ["branch:0>1", "straight:1>1"]);
  assert.equal(rows[3].incoming, true);
  assert.deepEqual(kinds(rows[3]), []);

  // two tips forking from the same commit: the second line bends into the first one's lane
  const fork = layoutGraph([c("t1", "a"), c("t2", "a"), c("a")]);
  assert.deepEqual(fork.rows.map((r) => r.lane), [0, 1, 0]);
  assert.deepEqual(kinds(fork.rows[1]), ["branch:1>0", "straight:0>0"]);
  assert.equal(fork.maxLanes, 2);
});

test("a free lane is reused", () => {
  const { rows, maxLanes } = layoutGraph([c("m", "b", "f"), c("f", "a"), c("b", "a"), c("a"), c("x", "y"), c("y")]);
  assert.equal(maxLanes, 2);
  assert.equal(rows[4].lane, 0);
});

test("octopus merge: three extra parents get lanes 1, 2, 3", () => {
  const { rows, maxLanes } = layoutGraph([c("m", "a", "b", "c", "d"), c("d"), c("c"), c("b"), c("a")]);
  assert.equal(maxLanes, 4);
  assert.deepEqual(kinds(rows[0]), ["merge:0>1", "merge:0>2", "merge:0>3", "straight:0>0"]);
  assert.deepEqual(rows.slice(1).map((r) => r.lane), [3, 2, 1, 0]);
  assert.equal(new Set(rows[0].edges.map((e) => e.color)).size, 4);
});

test("several root commits side by side", () => {
  const { rows, maxLanes } = layoutGraph([c("x"), c("y"), c("z", "w"), c("w")]);
  assert.equal(maxLanes, 1); // each root frees its lane at once
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0, 0]);
  assert.deepEqual(rows.map((r) => r.incoming), [false, false, false, true]);
});

test("two unrelated tips at the same time use two lanes", () => {
  const { rows, maxLanes } = layoutGraph([c("a2", "a1"), c("b2", "b1"), c("a1"), c("b1")]);
  assert.equal(maxLanes, 2);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0, 1]);
});

test("criss-cross merges: first parent that is already waited for: a branch edge into that lane", () => {
  // m1 = merge(a1, b1); m2 = merge(b1, a1); both on top of a0/b0 tips
  const list = [c("m2", "b1", "a1"), c("m1", "a1", "b1"), c("a1", "r"), c("b1", "r"), c("r")];
  const { rows, maxLanes } = layoutGraph(list);
  assert.ok(maxLanes <= 3);
  // m1 is a tip: new lane; its first parent a1 is already waited for by lane 1 -> a branch edge into it, lane freed
  assert.equal(rows[1].edges.some((e) => e.kind === "branch" && e.toLane !== e.fromLane), true);
  // every line that was opened is closed again by the end: nothing is left waiting but nothing is lost
  const { state } = layoutGraph(list);
  assert.deepEqual(state.lanes, []);
});

test("parents outside the page keep their lanes open (state)", () => {
  const { state } = layoutGraph([c("c", "b"), c("x", "y")]);
  assert.deepEqual(state.lanes.map((l) => l?.sha), ["b", "y"]);
});

test("paging: laying out pages one by one equals laying out the whole list", () => {
  const list = [c("m", "b", "f"), c("f", "a"), c("b", "a"), c("a", "r"), c("z", "r"), c("r")];
  const whole = layoutGraph(list);
  let state, rows = [], maxLanes = 0;
  for (let i = 0; i < list.length; i += 2) {
    const p = layoutGraph(list.slice(i, i + 2), { state });
    state = p.state; rows.push(...p.rows); maxLanes = Math.max(maxLanes, p.maxLanes);
  }
  assert.deepEqual(rows, whole.rows);
  assert.equal(maxLanes, whole.maxLanes);
  assert.deepEqual(state, whole.state);
});

test("the input state is not modified", () => {
  const first = layoutGraph([c("c", "b")]);
  const snap = JSON.stringify(first.state);
  layoutGraph([c("b", "a")], { state: first.state });
  assert.equal(JSON.stringify(first.state), snap);
});

test("empty list", () => {
  const r = layoutGraph([]);
  assert.deepEqual(r.rows, []);
  assert.equal(r.maxLanes, 0);
});
