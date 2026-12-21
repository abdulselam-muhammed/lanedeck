// The work map reads in the interface's direction (#116).
//   node --test tests/flowgrid.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitX, stageX } from "../src/lib/inbox/flowgrid.mjs";

test("stageX: stage 1 is on the left in LTR and on the right in RTL, over the same columns", () => {
  const row = (rtl) => [0, 1, 2].map((j) => stageX(j, 3, 436, rtl));
  assert.deepEqual(row(false), [0, 436, 872]);
  assert.deepEqual(row(true), [872, 436, 0]);
  // a short last row starts on the reading side too
  assert.equal(stageX(0, 3, 436, false), 0);
  assert.equal(stageX(0, 3, 436, true), 872);
});

test("fitX: a map that fits is centred the same way; one too wide keeps its first stage in view", () => {
  const box = { x: 0, w: 1000 };
  assert.equal(fitX(box, 0.5, 900, 32, false), 200);
  assert.equal(fitX(box, 0.5, 900, 32, true), 200);
  assert.equal(fitX(box, 1, 500, 12, false), 12); // left edge at the padding
  assert.equal(fitX(box, 1, 500, 12, true) + box.w, 488); // right edge at the padding
});
