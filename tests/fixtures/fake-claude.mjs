// A FAKE Claude Code CLI for the Telegram chat tests and local checks: it never calls any model. It reads the message on stdin and
// prints `claude -p --output-format stream-json --verbose --include-partial-messages` lines, written in odd pieces so a JSON line
// arrives split over several chunks. FAKE_CLAUDE_LOG=<file>: append { args, cwd, stdin, mcp } as one JSON line per run (mcp: the
// --mcp-config file's content while the run had it).
// The message decides what happens: "hang" never ends (timeout, /stop), "fail" ends with an error result, "long" answers 9000
// characters, "old-cli" behaves like a CLI that does not know --permission-prompts; anything else is echoed back.
// The bot agent (#95): with --mcp-config, every line "mcp <tool> <json args>" of the message starts the configured MCP server (the
// real server/mcp/lanedeck-mcp.mjs), calls that tool through it and answers with what it returned. FAKE_CLAUDE_GONE=<id,...>:
// a --resume of one of these ids fails like a session that no longer exists.
import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", main);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function out(obj) {
  const line = JSON.stringify(obj) + "\n";
  const cut = Math.max(1, Math.floor(line.length / 3));
  process.stdout.write(line.slice(0, cut));
  await sleep(2);
  process.stdout.write(line.slice(cut));
}
const argOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

/** Start the --mcp-config server and call the tools of `calls` ([{ tool, args }]) through it; resolves the texts. */
async function mcpCalls(cfgFile, calls) {
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const name = Object.keys(cfg.mcpServers)[0];
  const srv = cfg.mcpServers[name];
  const child = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ["pipe", "pipe", "inherit"] });
  let buf = "", next = 1;
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch { /* not ours */ } }
  });
  const rpc = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const list = await rpc("tools/list", {});
  const texts = [];
  for (const c of calls) {
    const r = await rpc("tools/call", { name: c.tool, arguments: c.args });
    texts.push({ tool: c.tool, error: !!r.result?.isError, text: r.result?.content?.[0]?.text ?? JSON.stringify(r.error) });
  }
  child.stdin.end();
  return { names: (list.result?.tools ?? []).map((t) => t.name), texts };
}

async function main() {
  const cfgFile = argOf("--mcp-config");
  let mcp = null;
  try { if (cfgFile) mcp = JSON.parse(fs.readFileSync(cfgFile, "utf8")); } catch { mcp = "unreadable"; }
  if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd(), stdin: input, mcp }) + "\n");
  const msg = input.trim();
  if (msg === "old-cli" && args.includes("--permission-prompts")) { process.stderr.write("error: unknown option '--permission-prompts'\n"); process.exitCode = 1; return; }
  const sid = argOf("--resume") ?? argOf("--session-id");
  if (argOf("--resume") && String(process.env.FAKE_CLAUDE_GONE || "").split(",").includes(sid)) { process.stderr.write(`No conversation found with session ID: ${sid}\n`); process.exitCode = 1; return; }
  await out({ type: "system", subtype: "init", session_id: sid, cwd: process.cwd(), tools: cfgFile ? [] : ["Read", "Write"] });
  if (msg === "hang") { setInterval(() => {}, 1000); return; }
  const calls = cfgFile ? msg.split("\n").map((l) => l.match(/^mcp (\w+)\s*(.*)$/)).filter(Boolean).map((m) => ({ tool: m[1], args: m[2] ? JSON.parse(m[2]) : {} })) : [];
  let answer;
  if (calls.length) {
    const r = await mcpCalls(cfgFile, calls);
    answer = r.texts.map((x) => `${x.tool}${x.error ? " (error)" : ""}: ${x.text}`).join("\n");
  } else {
    await out({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1", content: [] } }, session_id: sid, parent_tool_use_id: null });
    await out({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.txt" } }] }, session_id: sid, parent_tool_use_id: null });
    await out({ type: "assistant", message: { id: "msg_s", role: "assistant", content: [{ type: "text", text: "subagent text that must not show" }] }, session_id: sid, parent_tool_use_id: "toolu_1" });
    await out({ type: "system", subtype: "permission_denied", session_id: sid });
    answer = msg === "long" ? "word ".repeat(1800) : `You said: ${msg} <&>`;
  }
  await out({ type: "stream_event", event: { type: "message_start", message: { id: "msg_2", content: [] } }, session_id: sid, parent_tool_use_id: null });
  for (let i = 0; i < answer.length; i += 700) {
    await out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer.slice(i, i + 700) } }, session_id: sid, parent_tool_use_id: null });
    await sleep(5);
  }
  await out({ type: "assistant", message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: answer }] }, session_id: sid, parent_tool_use_id: null });
  if (msg === "fail") await out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid });
  else await out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: sid, duration_ms: 50 });
  process.exitCode = msg === "fail" ? 1 : 0; // no process.exit(): stdout may still be flushing into the pipe
}
