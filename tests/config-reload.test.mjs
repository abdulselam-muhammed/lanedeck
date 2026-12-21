// A config file without some sections (no "tools", no "machine") must survive any number of reloads (#77).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("reloadConfig works again and again with a minimal config file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ld-cfg-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "demo", inboxDir: dir }] }));
  const prev = process.env.LANEDECK_CONFIG;
  process.env.LANEDECK_CONFIG = file;
  const saved = globalThis.__laneDeckConfig;
  try {
    delete globalThis.__laneDeckConfig;
    const cfg = await import("../server/config.mjs?minimal=" + Date.now());
    const a = cfg.reloadConfig();
    const b = cfg.reloadConfig();
    const c = cfg.reloadConfig();
    assert.equal(c.projects[0].id, "demo");
    assert.ok(Object.isFrozen(a) && Object.isFrozen(b) && Object.isFrozen(c));
    assert.notEqual(a.tools, b.tools); // every build has its own copy of the defaults
  } finally {
    if (prev === undefined) delete process.env.LANEDECK_CONFIG; else process.env.LANEDECK_CONFIG = prev;
    globalThis.__laneDeckConfig = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
