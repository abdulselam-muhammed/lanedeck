// "Remove from lanedeck" (server/removedsessions.mjs): lanedeck's own permanent list of removed main sessions, its local-only
// route (/api/agents/removed through server/settings.mjs), the `removed` flag on the agents reply and the board filter
// (src/lib/sessionHide.mjs withoutRemoved). Against a temp config folder: transcripts are never involved.
//   node --test tests/removed-sessions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-removed-"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG = path.join(tmp, "config.json");
fs.writeFileSync(CONFIG, JSON.stringify({ projects: [{ id: "demo-app", name: "demo-app", repoPath: tmp }] }));
process.env.LANEDECK_CONFIG = CONFIG;

const { changeRemoved, removedFile, removedList, withRemoved } = await import("../server/removedsessions.mjs");
const { createSettings } = await import("../server/settings.mjs");
const { withoutRemoved } = await import("../src/lib/sessionHide.mjs");

const A = "11111111-2222-4333-8444-555555555555";
const B = "22222222-3333-4444-8555-666666666666";

test("remove / restore: kept next to the config, newest first, never expires; bad input is a 400", () => {
  const file = path.join(tmp, "store", "removed-sessions.json");
  assert.deepEqual(removedList(file), [], "no file: nothing removed");
  assert.equal(removedFile(), path.join(tmp, "removed-sessions.json"), "in lanedeck's data folder, next to the config");
  changeRemoved("remove", { id: A, name: "  Checkout\n flow " }, { file, now: 1 });
  const l = changeRemoved("remove", { id: B, name: "Search" }, { file, now: 2 });
  assert.deepEqual(l, [{ id: B, name: "Search", at: 2 }, { id: A, name: "Checkout flow", at: 1 }]);
  assert.deepEqual(changeRemoved("restore", { id: A }, { file }), [{ id: B, name: "Search", at: 2 }]);
  for (const [action, body] of [["delete", { id: A }], ["remove", { id: "../x" }], ["remove", {}]]) {
    assert.throws(() => changeRemoved(action, body, { file }), (e) => e.status === 400);
  }
  fs.writeFileSync(file, "{broken");
  assert.deepEqual(removedList(file), [], "an unreadable file is an empty list");
});

test("the agents reply marks removed sessions; the board and the table leave them and their subagents out", () => {
  const file = path.join(tmp, "mark.json");
  const value = { agents: [{ id: "k1", session: A }, { id: "k2", session: B }], sessions: [{ id: A }, { id: B }] };
  assert.equal(withRemoved(value, file), value, "nothing removed: the reply as it was");
  changeRemoved("remove", { id: A, name: "a" }, { file });
  const marked = withRemoved(value, file);
  assert.deepEqual(marked.sessions.map((s) => s.removed ?? null), [true, null]);
  const kept = withoutRemoved(marked.sessions, marked.agents);
  assert.deepEqual([kept.sessions.map((s) => s.id), kept.agents.map((a) => a.id)], [[B], ["k2"]]);
  const now = withoutRemoved(value.sessions, value.agents, new Set([B]));
  assert.deepEqual([now.sessions.map((s) => s.id), now.agents.map((a) => a.id)], [[A], ["k1"]], "removed on the page a moment ago");
  const same = withoutRemoved(value.sessions, value.agents);
  assert.equal(same.sessions, value.sessions);
});

test("the route: local-only, CSRF on POST; remove then restore through Settings", async (t) => {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const port = srv.address().port;
  const settings = createSettings({ port, broadcast: () => {} });
  srv.on("request", async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (!(await settings.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  const host = `127.0.0.1:${port}`;
  const call = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host, ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const { csrf } = (await call("GET", "/api/settings/csrf")).body;
  const write = { origin: `http://${host}`, "x-csrf-token": csrf };
  assert.deepEqual((await call("GET", "/api/agents/removed")).body, { removed: [] });
  assert.equal((await call("POST", "/api/agents/removed", { body: { action: "remove", id: A } })).status, 403, "no CSRF token: refused");
  assert.equal((await call("POST", "/api/agents/removed", { body: { action: "remove", id: A }, headers: { ...write, "x-forwarded-for": "1.2.3.4" } })).status, 403, "through a proxy: refused");
  assert.equal((await call("POST", "/api/agents/removed", { body: { action: "nope", id: A }, headers: write })).status, 400);
  const r = await call("POST", "/api/agents/removed", { body: { action: "remove", id: A, name: "Checkout" }, headers: write });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.removed.map((x) => [x.id, x.name]), [[A, "Checkout"]]);
  assert.deepEqual((await call("GET", "/api/agents/removed")).body.removed.map((x) => x.id), [A]);
  const back = await call("POST", "/api/agents/removed", { body: { action: "restore", id: A }, headers: write });
  assert.deepEqual(back.body.removed, []);
  assert.equal((await call("DELETE", "/api/agents/removed")).status, 405);
});
