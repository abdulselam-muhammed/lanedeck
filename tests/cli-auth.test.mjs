// The claude CLI's sign-in state (#133): the parser of `claude auth status` and the cache the header, Settings and the New
// session run read. No real CLI is run: `run` is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";

const { parseAuthStatus, createCliAuth } = await import("../server/session/cli-auth.mjs");

test("parseAuthStatus: loggedIn and authMethod only; anything else (an email, an org) is dropped; no JSON -> null", () => {
  assert.deepEqual(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.com","orgName":"Demo"}'), { loggedIn: true, method: "claude.ai" });
  assert.deepEqual(parseAuthStatus('{\n  "loggedIn": false\n}\n'), { loggedIn: false, method: null });
  // a warning line before the JSON is skipped
  assert.deepEqual(parseAuthStatus('Warning: something\n{"loggedIn":true,"authMethod":"api_key"}'), { loggedIn: true, method: "api_key" });
  // an odd method string is not passed on
  assert.equal(parseAuthStatus('{"loggedIn":true,"authMethod":"<script>"}').method, null);
  for (const bad of ["", "Logged in as someone", "{broken", '{"loggedIn":"yes"}', null, undefined]) assert.equal(parseAuthStatus(bad), null);
});

function harness({ found = true, outs = [], missing = false } = {}) {
  const calls = [];
  const changes = [];
  let clock = 1000;
  let release = null;
  const run = (file, args, opts) => {
    calls.push({ file, args, opts });
    const out = outs.length > 1 ? outs.shift() : outs[0];
    if (out === "hold") return new Promise((r) => { release = () => r({ code: 0, out: '{"loggedIn":true}' }); });
    return Promise.resolve({ code: 0, out, missing });
  };
  const auth = createCliAuth({ claude: () => ({ found, cmd: found ? { file: "/opt/claude", pre: ["cli.js"] } : null }), run, now: () => clock, everyMs: 60_000, onChange: (v) => changes.push(v.state) });
  return { auth, calls, changes, tick: (ms) => (clock += ms), release: () => release?.() };
}

test("createCliAuth: get() never spawns; refresh() asks `claude auth status` once, shares a running check, reports changes only", async () => {
  const h = harness({ outs: ['{"loggedIn":false}', '{"loggedIn":false}', '{"loggedIn":true,"authMethod":"claude.ai"}'] });
  assert.deepEqual(h.auth.get(), { state: "checking", method: null, checkedAt: null });
  h.auth.get(); h.auth.get();
  assert.equal(h.calls.length, 0, "reading the cache spawns nothing");
  assert.equal((await h.auth.refresh()).state, "logged_out");
  assert.deepEqual(h.calls[0].args, ["cli.js", "auth", "status"]);
  assert.equal(h.calls[0].file, "/opt/claude");
  assert.ok(h.calls[0].opts.timeout > 0);
  assert.equal((await h.auth.refresh()).state, "logged_out");
  assert.deepEqual(h.changes, ["logged_out"], "the same state twice is one change");
  const v = await h.auth.refresh();
  assert.deepEqual([v.state, v.method], ["ok", "claude.ai"]);
  assert.deepEqual(h.changes, ["logged_out", "ok"]);
  assert.equal(h.auth.get().state, "ok");

  // two refreshes while one is running: one spawn
  const g = harness({ outs: ["hold"] });
  const a = g.auth.refresh(), b = g.auth.refresh();
  assert.equal(a, b);
  g.release();
  await a;
  assert.equal(g.calls.length, 1);
});

test("createCliAuth: no CLI -> missing without a spawn; an older CLI (no JSON) -> unknown; a vanished binary -> missing", async () => {
  const none = harness({ found: false });
  assert.equal((await none.auth.refresh()).state, "missing");
  assert.equal(none.calls.length, 0);
  assert.equal((await harness({ outs: ["error: unknown command 'auth'"] }).auth.refresh()).state, "unknown");
  assert.equal((await harness({ outs: [""], missing: true }).auth.refresh()).state, "missing");
});

test("createCliAuth: start() checks at once and then on the interval (unref'd); stop() ends it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = harness({ outs: ['{"loggedIn":true}'] });
  h.auth.start();
  h.auth.start(); // twice: one timer
  await Promise.resolve(); await new Promise((r) => setImmediate(r));
  assert.equal(h.calls.length, 1);
  t.mock.timers.tick(60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls.length, 2);
  h.auth.stop();
  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls.length, 2);
});
