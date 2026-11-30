import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchSkippingMissing } from "../server/prs/fetchrefs.mjs";

const specs = ["+refs/heads/main:refs/viewer/base/main", "+refs/pull/1/head:refs/viewer/pr/1", "+refs/heads/gone:refs/viewer/base/gone"];

test("normal case: a single git call", async () => {
  const calls = [];
  const run = async (sp) => { calls.push(sp); return { code: 0, out: "", err: "" }; };
  const r = await fetchSkippingMissing(run, specs);
  assert.equal(calls.length, 1);
  assert.deepEqual(r.missing, []);
});

test("a missing ref is dropped and the rest fetched in a retry", async () => {
  const calls = [];
  const run = async (sp) => {
    calls.push(sp);
    return sp.some((s) => s.includes("refs/heads/gone:")) ? { code: 128, out: "", err: "fatal: couldn't find remote ref refs/heads/gone\n" } : { code: 0, out: "", err: "" };
  };
  const r = await fetchSkippingMissing(run, specs);
  assert.equal(r.res.code, 0);
  assert.deepEqual(r.missing, [specs[2]]);
  assert.deepEqual(calls[1], [specs[0], specs[1]]);
});

test("several missing refs (git names one per attempt) are all skipped", async () => {
  const run = async (sp) => {
    const bad = sp.find((s) => s.includes("refs/pull/1/") || s.includes("refs/heads/gone:"));
    return bad ? { code: 128, out: "", err: `fatal: couldn't find remote ref ${bad.replace(/^\+/, "").split(":")[0]}\n` } : { code: 0, out: "", err: "" };
  };
  const r = await fetchSkippingMissing(run, specs);
  assert.equal(r.res.code, 0);
  assert.equal(r.missing.length, 2);
});

test("any other failure is surfaced unchanged", async () => {
  const run = async () => ({ code: 128, out: "", err: "fatal: unable to access remote\n" });
  const r = await fetchSkippingMissing(run, specs);
  assert.equal(r.res.code, 128);
  assert.deepEqual(r.missing, []);
});
