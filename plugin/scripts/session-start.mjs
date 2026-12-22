// lanedeck plugin hook (SessionStart: startup, resume, clear, compact): in a project that has a .lanedeck/ folder, prints the project's
// derived state (branch, last commits, uncommitted files, the map's now line and steps, open tasks) and .lanedeck/handoff.md to stdout,
// which Claude Code adds to the new session's context. Outside a lanedeck project it prints nothing. It never blocks: always exit code 0,
// git calls time out, any error is swallowed. Dependency-free Node (>= 18), no shell; the logic lives in lib/session-context.mjs.
import { buildContext } from "./lib/session-context.mjs";

/** The hook JSON on stdin, with a short wait so a terminal or a silent parent never hangs the hook. */
function readInput(ms = 500) {
  return new Promise((resolve) => {
    let raw = "";
    if (process.stdin.isTTY) return resolve("");
    const done = () => { clearTimeout(timer); resolve(raw); };
    const timer = setTimeout(() => { process.stdin.pause(); resolve(raw); }, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

async function main() {
  let input = {};
  try { input = JSON.parse(await readInput()) || {}; } catch { /* no or bad JSON: use the working folder */ }
  const text = await buildContext(typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd(), { source: input.source });
  if (text) process.stdout.write(text);
}

main().then(() => { process.exitCode = 0; }, () => { process.exitCode = 0; });
