// POST /api/mcp/call: the one route the lanedeck MCP server (server/mcp/lanedeck-mcp.mjs, started by the Claude CLI of a bot-agent
// run) calls. Body { tool, args } -> { ok: true, text } | { ok: false, error }.
// Who may call it (on top of server/guard.mjs, which already ran):
//   * straight from this machine only: a loopback socket, a loopback Host, no proxy / tunnel header (guard.isLocal). A remote
//     client holding the dashboard's access token is refused: that token is for the pages, not for this route;
//   * no browser: no Origin and no Sec-Fetch-Site header, and a JSON body (a page on another site cannot send one without a
//     preflight that nobody answers);
//   * a live run token in `x-lanedeck-run`. The token alone decides the project (server/mcp/tokens.mjs): the body never names one.
const MAX_BODY = 16 * 1024;

const reply = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  const parts = []; let n = 0;
  req.on("data", (d) => { n += d.length; if (n > MAX_BODY) { resolve(undefined); req.destroy(); } else parts.push(d); });
  req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { resolve(undefined); } });
  req.on("error", () => resolve(undefined));
});

/** Why a request may not use the route (a short reason), or null. Exported for the tests. */
export function refusal(req, isLocal) {
  if (req.method !== "POST") return [405, "method not allowed"];
  if (!isLocal(req)) return [403, "local only"];
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return [403, "not for browsers"];
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return [415, "application/json required"];
  return null;
}

/**
 * @param {{ tokens: ReturnType<typeof import("./tokens.mjs").createTokens>, tools: { call: Function }, isLocal: (req: import("node:http").IncomingMessage) => boolean }} o
 */
export function createMcpHttp({ tokens, tools, isLocal }) {
  /** Answers /api/mcp/call (true), or false for any other path. */
  async function handle(req, res, url) {
    if (url.pathname !== "/api/mcp/call") return false;
    const why = refusal(req, isLocal);
    if (why) return reply(res, why[0], { ok: false, error: why[1] }), true;
    const ctx = tokens.resolve(String(req.headers["x-lanedeck-run"] || ""));
    if (!ctx) return reply(res, 401, { ok: false, error: "this run has ended" }), true;
    const body = await readBody(req);
    if (!body || typeof body !== "object" || typeof body.tool !== "string") return reply(res, 400, { ok: false, error: "bad request" }), true;
    try {
      const text = await tools.call(ctx, body.tool, body.args ?? {});
      return reply(res, 200, { ok: true, text }), true;
    } catch (e) {
      // A refusal the model should read; anything else stays generic (a message could carry a path).
      return reply(res, 200, { ok: false, error: e?.tool ? String(e.message).slice(0, 500) : "lanedeck could not answer this call" }), true;
    }
  }
  return { handle };
}
