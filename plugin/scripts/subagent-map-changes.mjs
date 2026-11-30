// lanedeck plugin hook (SubagentStop): in a project that has .lanedeck/map.md, a subagent that changed something (edited files,
// committed, pushed, opened a PR) must end its final report with a "Map changes:" section (protocol: a subagent never edits map.md;
// the parent applies the changes as each subagent finishes). Read-only subagents are never blocked.
// Blocks the stop ONCE (exit code 2, the message on stderr is sent to the subagent) and never when stop_hook_active is true.
// Dependency-free Node (>= 18), no shell; reads only the hook JSON on stdin, the existence of map.md and the tail of the
// subagent's own transcript; it never prints any file content. The logic lives in lib/map-changes.mjs.
import { run } from "./lib/map-changes.mjs";

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const { code, reason } = run(raw);
  if (reason) process.stderr.write(reason + "\n");
  return code;
}

main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 0; });
