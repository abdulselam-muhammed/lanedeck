// The claude CLI's sign-in state (#133), for the header chip, Settings -> Session context and the New session run, which needs
// a signed-in CLI for the handoff fork and the first turn. `claude auth status` prints JSON ({ loggedIn, authMethod, ... }).
//
// The server asks at start, every AUTH_EVERY_MS, after a run that failed, and when a page asks for a fresh check (one at a time:
// a check already running is shared). A page request never spawns: the routes and the live channel read the cache.
// Only `loggedIn` and `authMethod` are kept; the account's other fields (an email, an organization) never leave this module.
//
// States: "checking" (not asked yet) | "ok" | "logged_out" | "missing" (no CLI found) | "unknown" (no JSON: an older CLI
// without `auth status`, or it failed; never blocks a run).
import { runFile } from "../platform.mjs";

export const AUTH_EVERY_MS = 5 * 60e3;
const AUTH_TIMEOUT_MS = 20e3;

/** `claude auth status` output -> { loggedIn, method } or null (no JSON object with a boolean loggedIn in it). */
export function parseAuthStatus(out) {
  const text = String(out ?? "");
  const i = text.indexOf("{"), j = text.lastIndexOf("}");
  if (i < 0 || j < i) return null;
  let o;
  try { o = JSON.parse(text.slice(i, j + 1)); } catch { return null; }
  if (typeof o?.loggedIn !== "boolean") return null;
  const method = typeof o.authMethod === "string" && /^[A-Za-z0-9._ -]{1,40}$/.test(o.authMethod) ? o.authMethod : null;
  return { loggedIn: o.loggedIn, method };
}

/**
 * @param {object} o
 * @param {() => { cmd, found }} o.claude         server/session/newsession.mjs findClaude
 * @param {Function} [o.run]                      runFile(file, args, { timeout }) -> { code, out }
 * @param {(view) => void} [o.onChange]           the state or the method changed (the live channel's `cli.auth`)
 */
export function createCliAuth({ claude, run = runFile, now = Date.now, everyMs = AUTH_EVERY_MS, timeoutMs = AUTH_TIMEOUT_MS, onChange = () => {} }) {
  let state = { state: "checking", method: null, checkedAt: null };
  let inflight = null, timer = null;
  const get = () => ({ ...state });

  async function ask() {
    const c = claude();
    if (!c?.found || !c.cmd) return { state: "missing", method: null };
    const r = await run(c.cmd.file, [...(c.cmd.pre ?? []), "auth", "status"], { timeout: timeoutMs });
    if (r?.missing) return { state: "missing", method: null };
    const p = parseAuthStatus(r?.out);
    if (!p) return { state: "unknown", method: null };
    return { state: p.loggedIn ? "ok" : "logged_out", method: p.loggedIn ? p.method : null };
  }

  /** Ask the CLI now (or join the check that is running). -> the new view. */
  function refresh() {
    if (inflight) return inflight;
    inflight = ask().catch(() => ({ state: "unknown", method: null })).then((s) => {
      inflight = null;
      const changed = s.state !== state.state || s.method !== state.method;
      state = { ...s, checkedAt: now() };
      if (changed) try { onChange(get()); } catch (e) { console.error("cli.auth", e?.message ?? e); }
      return get();
    });
    return inflight;
  }

  return {
    get, refresh,
    start() { if (timer) return; void refresh(); timer = setInterval(() => void refresh(), everyMs); timer.unref?.(); },
    stop() { clearInterval(timer); timer = null; },
  };
}
