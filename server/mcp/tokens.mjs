// The run tokens of the lanedeck MCP server (#95). One token per bot-agent run, bound to ONE project: the stdio MCP process
// sends it with every call and lanedeck answers for that project only (server/mcp/http.mjs). The model never names a project.
// Tokens live in memory only, are revoked when the run ends and expire on their own after `ttlMs` (a crashed run).
// The map is keyed by the token's SHA-256, so a lookup never compares secrets character by character.
import crypto from "node:crypto";

const digest = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const PROJECT_ID = /^[\w-]{1,40}$/;

export function createTokens({ now = Date.now } = {}) {
  const byHash = new Map(); // sha256(token) -> { pid, runId, expires }
  const sweep = () => { const t = now(); for (const [k, v] of byHash) if (v.expires <= t) byHash.delete(k); };
  return {
    /** A new token for a run of project `pid`. `ttlMs`: when it stops working even if nobody revokes it. */
    issue(pid, { runId = null, ttlMs = 30 * 60e3 } = {}) {
      if (!PROJECT_ID.test(String(pid))) throw new Error("bad project id");
      sweep();
      const token = crypto.randomBytes(32).toString("base64url");
      byHash.set(digest(token), { pid, runId, expires: now() + Math.max(1000, ttlMs) });
      return token;
    },
    /** The { pid, runId } a token is bound to, or null (unknown, revoked or expired). */
    resolve(token) {
      if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
      const k = digest(token);
      const e = byHash.get(k);
      if (!e) return null;
      if (e.expires <= now()) { byHash.delete(k); return null; }
      return { pid: e.pid, runId: e.runId };
    },
    revoke(token) { if (typeof token === "string") byHash.delete(digest(token)); },
    size: () => { sweep(); return byHash.size; },
  };
}
