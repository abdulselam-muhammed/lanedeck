import test from "node:test";
import assert from "node:assert/strict";
import { createLatest } from "../src/lib/issues/stale.mjs";

test("only the newest ticket is latest", () => {
  const g = createLatest();
  const a = g.next();
  assert.equal(g.isLatest(a), true);
  const b = g.next();
  assert.equal(g.isLatest(a), false);
  assert.equal(g.isLatest(b), true);
});

test("a late answer for an older request is dropped", async () => {
  const g = createLatest();
  let shown = null;
  const ask = async (v, ms) => { const t = g.next(); await new Promise((r) => setTimeout(r, ms)); if (g.isLatest(t)) shown = v; };
  await Promise.all([ask("old", 30), ask("new", 5)]);
  assert.equal(shown, "new");
});
