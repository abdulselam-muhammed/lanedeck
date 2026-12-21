// Runs git for the graph: an argument array (never a shell), cwd = the project folder, no prompts, no optional locks (a read must
// not write into .git), no stdin, a timeout and a cap on the output. Resolves { code, out, err, truncated }; never rejects.
// The actions (server/git/actions.mjs) pass `env` for the few variables that make a write fail fast instead of waiting for a person.
import { killTree, safeSpawn } from "../platform.mjs";
import config from "../config.mjs";

/** git options in front of every call: repo-config hooks that could run programs on a read are switched off. */
const BASE = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-c", "color.ui=never", "-c", "log.showSignature=false"];

/** @returns {Promise<{ code: number, out: string, err: string, truncated: boolean }>} code -1: could not start, -2: timeout */
export function git(cwd, args, { timeout = 20000, maxBytes = 16 << 20, git: bin = config.tools?.git || "git", env = {} } = {}) {
  return new Promise((resolve) => {
    let done = false, timer = null, c, size = 0, truncated = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve({ truncated, ...v }); } };
    try {
      c = safeSpawn(bin, [...BASE, ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } }, (e) => finish({ code: -1, out: "", err: String(e) }));
    } catch (e) { return finish({ code: -1, out: "", err: String(e) }); }
    const out = [], err = [];
    c.stdout.on("data", (d) => {
      if (truncated) return;
      size += d.length;
      if (size > maxBytes) { out.push(d.subarray(0, Math.max(0, d.length - (size - maxBytes)))); truncated = true; killTree(c); return; }
      out.push(d);
    });
    c.stderr.on("data", (d) => { if (err.length < 64) err.push(d); });
    c.on("error", (e) => finish({ code: -1, out: "", err: String(e) }));
    c.on("close", (code) => finish({ code: truncated ? 0 : code, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") }));
    timer = setTimeout(() => { killTree(c); finish({ code: -2, out: "", err: `timeout after ${timeout} ms` }); }, timeout);
  });
}
