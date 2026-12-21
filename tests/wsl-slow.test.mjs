import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

// A config with a distro name, so loading it never asks wsl.exe; every wsl / docker call below goes through the injected fake.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lanedeck-wsl-"));
fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ machine: { wslDistro: "testdistro" } }));
process.env.LANEDECK_CONFIG = path.join(tmp, "config.json");
const { RealRunners } = await import("../server/ci/real.mjs");

// The log followers are faked too: a silent child that never prints and never ends.
const spawn = () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0 });
const mk = (exec, root = fs.mkdtempSync(path.join(tmp, "root-"))) => new RealRunners({ root, exec, spawn, wsl: true });
const isList = (a) => a.includes("-l");
const PS = JSON.stringify({ Names: "runner-1", Image: "myoung34/github-runner:latest", ID: "abc123", Status: "Up 2 hours" });
const good = async (cmd, args) => {
  if (isList(args)) return { code: 0, out: "  NAME       STATE     VERSION\n* testdistro Running   2\n", err: "" };
  if (args.includes("ps")) return { code: 0, out: PS + "\n", err: "" };
  if (args.includes("inspect")) return { code: 0, out: '["RUNNER_NAME=r1","LABELS=x"]|2026-01-01T00:00:00Z', err: "" };
  return { code: 0, out: "", err: "" };
};
const timeout = async () => ({ code: -2, out: "", err: "timeout after 30000 ms" });

test("wsl -l -v is given 30 s", async () => {
  const seen = [];
  const r = mk(async (cmd, args, opts) => { seen.push([args, opts.timeout]); return timeout(); });
  await r.discover(r.machines[0]);
  assert.equal(seen[0][1], 30000);
});

test("a timeout of wsl -l -v sets the stale message and does not throw", async () => {
  const r = mk(timeout);
  assert.equal(await r.discover(r.machines[0]), false);
  assert.match(r.state.stale, /WSL is not answering \(no reply in 30 s\); retrying/);
  assert.equal(r.state.checkedAt, null);
  assert.equal(r.state.lastOkAt, null);
});

test("a good reading clears stale, sets lastOkAt and saves the picture without secrets", async () => {
  const root = fs.mkdtempSync(path.join(tmp, "root-"));
  const r = mk(good, root);
  r.state.stale = "WSL is not answering (no reply in 30 s); retrying";
  await r.discover(r.machines[0]);
  assert.equal(r.state.stale, null);
  assert.ok(Date.parse(r.state.lastOkAt) > 0);
  assert.equal(r.state.runners.length, 1);
  const saved = fs.readFileSync(path.join(root, "data", "real", "local-picture.json"), "utf8");
  const j = JSON.parse(saved);
  assert.equal(j.version, 1);
  assert.equal(j.runners[0].container, "runner-1");
  assert.ok(!/TOKEN|ACCESS|ENV/i.test(saved));
});

test("after a restart the saved picture is shown stale with its time; a fresh reading replaces it", async () => {
  const root = fs.mkdtempSync(path.join(tmp, "root-"));
  await mk(good, root).discover(); // writes the picture
  const r = mk(timeout, root);
  assert.equal(r.restored, true);
  assert.equal(r.state.runners.length, 1);
  assert.equal(r.state.runners[0].container, "runner-1");
  assert.match(r.state.stale, /last reading from/);
  assert.ok(Date.parse(r.state.lastOkAt) > 0);
  await r.discover(r.machines[0]); // WSL still slow: the picture stays, the message says so
  assert.match(r.state.stale, /WSL is not answering/);
  assert.equal(r.state.runners.length, 1);
  r.exec = good;
  await r.discover(r.machines[0]);
  assert.equal(r.state.stale, null);
  assert.equal(r.restored, false);
});

test("a broken or foreign picture file is ignored", () => {
  const root = fs.mkdtempSync(path.join(tmp, "root-"));
  const dir = path.join(root, "data", "real");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "local-picture.json"), JSON.stringify({ version: 1, savedAt: "2026-01-01T00:00:00Z", runners: [{ container: "bad name; rm" }] }));
  assert.equal(mk(timeout, root).restored, false);
  fs.writeFileSync(path.join(dir, "local-picture.json"), "{not json");
  assert.equal(mk(timeout, root).restored, false);
});

// ---- docker ps must not ask Docker for Size (issue #110) ----
const psLines = [
  { ID: "abc123", Names: "runner-1", Image: "myoung34/github-runner:latest", Status: "Up 2 hours" },
  { ID: "def456", Names: "web", Image: "nginx", Status: "Up 1 hour" },
].map((x) => JSON.stringify(x)).join("\n");

test("docker ps asks only for the fields it reads: no {{json .}}, no Size, no Mounts", async () => {
  const seen = [];
  const exec = async (cmd, args) => { seen.push(args); return good(cmd, args); };
  const r = mk(exec);
  await r.discover(r.machines[0]);
  const all = seen.filter((a) => a.includes("ps") || a.includes("stats"));
  assert.ok(all.length >= 1);
  for (const a of all) {
    const line = a.join(" ");
    assert.ok(!line.includes("{{json .}}"), line);
    assert.ok(!/\.Size|\.Mounts|\.Ports/i.test(line), line);
  }
  const ps = seen.find((a) => a.includes("ps"));
  assert.ok(ps.includes("--format"));
  assert.match(ps[ps.indexOf("--format") + 1], /^\{"ID":\{\{json \.ID\}\},"Names":\{\{json \.Names\}\}/);
});

test("the shared ps / stats formats (also used over ssh and natively) are slim", async () => {
  const mod = await import("../server/ci/real.mjs");
  for (const f of [mod.PS_FORMAT, mod.STATS_FORMAT]) assert.ok(!f.includes("{{json .}}") && !/Size|Mounts/.test(f), f);
  assert.deepEqual(mod.PS_ARGS.slice(0, 3), ["docker", "ps", "--format"]);
  JSON.parse(mod.PS_FORMAT.replace(/\{\{json \.\w+\}\}/g, '"x"'));
});

test("the new ps output parses: names with spaces or odd characters and extra fields are tolerated", async () => {
  const exec = async (cmd, args) => {
    if (isList(args)) return { code: 0, out: "* testdistro Running 2\n", err: "" };
    if (args.includes("ps")) {
      return { code: 0, out: psLines + "\n" + JSON.stringify({ ID: "x1", Names: "my runner", Image: "myoung34/github-runner", Status: "Up", Labels: "a=b,c=d" }) + "\nnot json\n", err: "" };
    }
    return good(cmd, args);
  };
  const r = mk(exec);
  await r.discover(r.machines[0]);
  const names = r.state.runners.map((x) => x.container);
  assert.deepEqual(names, ["runner-1"]); // "web" is no runner; "my runner" fails the container-name filter
  assert.equal(r.state.runners[0].status, "Up 2 hours");
  assert.equal(r.state.runners[0].image, "myoung34/github-runner:latest");
});

test("a docker ps timeout when the distro answers says so, not 'WSL busy'", async () => {
  const exec = async (cmd, args) => {
    if (isList(args)) return { code: 0, out: "* testdistro Running 2\n", err: "" };
    if (args.includes("ps")) return timeout();
    return good(cmd, args);
  };
  const r = mk(exec);
  assert.equal(await r.discover(r.machines[0]), false);
  assert.match(r.state.stale, /docker ps in testdistro timed out after 45 s/);
  assert.doesNotMatch(r.state.stale, /WSL busy/);
});
