// The lanedeck MCP server (#95); its entry file is server/mcp/lanedeck-mcp.mjs: a tiny stdio server (newline-delimited JSON-RPC 2.0, the MCP stdio transport) that the Claude CLI
// starts for a bot-agent run, from the per-run --mcp-config file lanedeck writes (server/telegram/botagent.mjs). It knows nothing
// itself: every tool call is forwarded to the running lanedeck over loopback (POST /api/mcp/call, server/mcp/http.mjs) with the
// run's token, and lanedeck answers for the ONE project that token is bound to. No tool takes a project; the model cannot pick one.
//   env LANEDECK_MCP_URL    http://127.0.0.1:<port>/api/mcp/call (loopback only; anything else is refused here)
//   env LANEDECK_MCP_TOKEN  the run token
// No dependency: node:http only (fetch would give up on a long send_to_session after its own header timeout).
import http from "node:http";
import { TOOLS, TOOL_NAMES } from "./defs.mjs";

const URL_ = process.env.LANEDECK_MCP_URL || "";
const TOKEN = process.env.LANEDECK_MCP_TOKEN || "";
const CALL_TIMEOUT_MS = 3 * 3600e3; // lanedeck enforces the real limits; this only ends a call that nobody answers
const VERSION = "1";

/** The loopback URL to call, or null. */
export function targetOf(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(x.hostname) || x.pathname !== "/api/mcp/call") return null;
    return x;
  } catch { return null; }
}

/** POST one tool call to lanedeck; resolves { ok, text } or { ok: false, error }. */
function forward(name, args) {
  const target = targetOf(URL_);
  if (!target || !TOKEN) return Promise.resolve({ ok: false, error: "lanedeck is not configured for this run" });
  const body = JSON.stringify({ tool: name, args: args ?? {} });
  return new Promise((resolve) => {
    const req = http.request({ hostname: target.hostname.replace(/^\[|\]$/g, ""), port: target.port, path: target.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), host: target.host, "x-lanedeck-run": TOKEN } }, (res) => {
      const parts = []; let n = 0;
      res.on("data", (d) => { n += d.length; if (n <= 1 << 20) parts.push(d); });
      res.on("end", () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { /* not JSON */ }
        resolve(j && typeof j === "object" ? (j.ok ? { ok: true, text: String(j.text ?? "") } : { ok: false, error: String(j.error ?? `lanedeck answered ${res.statusCode}`) }) : { ok: false, error: `lanedeck answered ${res.statusCode}` });
      });
    });
    req.setTimeout(CALL_TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve({ ok: false, error: "lanedeck is not reachable" }));
    req.end(body);
  });
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const result = (id, r) => send({ jsonrpc: "2.0", id, result: r });
const error = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function onMessage(m) {
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return;
  const isRequest = m.id !== undefined && m.id !== null;
  if (!isRequest) return; // notifications (initialized, cancelled): nothing to do
  switch (m.method) {
    case "initialize":
      return result(m.id, {
        protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "lanedeck", version: VERSION },
        instructions: "lanedeck's data about ONE project (the project is fixed; you cannot choose another one).",
      });
    case "ping": return result(m.id, {});
    case "tools/list": return result(m.id, { tools: TOOLS });
    case "tools/call": {
      const name = m.params?.name;
      if (!TOOL_NAMES.includes(name)) return result(m.id, { content: [{ type: "text", text: `unknown tool ${String(name).slice(0, 40)}` }], isError: true });
      const r = await forward(name, m.params?.arguments);
      return result(m.id, { content: [{ type: "text", text: r.ok ? r.text : r.error }], isError: !r.ok });
    }
    default: return error(m.id, -32601, "method not found");
  }
}

/** Serve MCP on stdin/stdout until stdin ends. */
export function main() {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    if (buf.length > 4 << 20) buf = ""; // a runaway line
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      onMessage(m).catch(() => { if (m?.id != null) error(m.id, -32603, "internal error"); });
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

