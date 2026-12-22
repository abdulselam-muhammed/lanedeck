// The header's claude CLI chip (src/lib/cliChip.mjs): always shown, green "CLI" when signed in, a red dot with a short title
// when New session cannot run, a grey "CLI" while the state is unknown. And its words in both languages.
//   node --test tests/clichip.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliChip } from "../src/lib/cliChip.mjs";
import { en, ar } from "../server/i18n/areas/layout.mjs";

test("every sign-in state has a chip: ok green, logged out / missing red with a short title, the rest grey", () => {
  assert.deepEqual(cliChip({ state: "ok", method: "claude.ai" }), { tone: "ok", label: "layout.cli.chip", title: "layout.cli.state.ok" });
  assert.deepEqual(cliChip({ state: "logged_out" }), { tone: "error", label: "layout.cli.chipLoggedOut", title: "layout.cli.chipLoggedOut" });
  assert.deepEqual(cliChip({ state: "missing" }), { tone: "error", label: "layout.cli.chipMissing", title: "layout.cli.chipMissing" });
  assert.deepEqual(cliChip({ state: "unknown" }), { tone: "idle", label: "layout.cli.chip", title: "layout.cli.state.unknown" });
  assert.equal(cliChip({ state: "checking" }).tone, "idle");
  assert.equal(cliChip(null).tone, "idle", "before the live channel answers: grey, never hidden");
  assert.equal(cliChip(undefined).title, "layout.cli.state.checking");
});

test("the chip's words: \"CLI\" alone when fine, two or three words on a problem, in en and ar", () => {
  for (const d of [en, ar]) {
    assert.equal(d["layout.cli.chip"], "CLI");
    for (const k of ["layout.cli.chipLoggedOut", "layout.cli.chipMissing"]) {
      assert.ok(d[k].startsWith("CLI: "), k);
      const words = d[k].split(/\s+/).length;
      assert.ok(words >= 2 && words <= 4, `${k}: ${d[k]}`);
    }
    assert.ok(d["layout.cli.okVia"].includes("{method}"));
  }
});
