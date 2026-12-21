// The settings page's Telegram API (local-only like the rest of /api/settings: server/settings.mjs checks loopback, Host, Origin and the
// CSRF token before this runs). The bot token is written to the local config file only and never sent back (the page gets "tokenSet").
//   GET  /api/telegram                       { projects: { <id>: status } }
//   POST /api/telegram/connect  { project, token }   getMe, save the token, new pairing code
//   POST /api/telegram/code     { project }          a new one-time pairing code
//   POST /api/telegram/chat     { project, enabled, timeoutMin }   chatting with the AI session from Telegram (server/telegram/chat.mjs)
//   POST /api/telegram/reset    { project }          "Reset assistant": the project's bot agent starts a new session (#95, = /new)
//   POST /api/telegram/test     { project }          a test message to the paired chat
//   POST /api/telegram/disconnect { project }        forget the token, the chat and the offset
// An error answer is { error: "<code>" } with a code the page translates (token_invalid, network, bot_in_use, no_project, not_paired, bad_request, failed).
import { checkSettings, getConfig, readUserFile, reloadConfig } from "../config.mjs";
import { TgError } from "./api.mjs";
import { MAX_TIMEOUT_MIN } from "./chat-logic.mjs";

const bad = (status, error) => Object.assign(new Error(error), { status, tgCode: error });

/** The projects of `next` get the telegram settings of `prev` (same id): the Telegram routes own them, a whole-config save never changes them. */
export function keepTelegram(next, prev) {
  if (!next || !Array.isArray(next.projects)) return next;
  const old = new Map((Array.isArray(prev?.projects) ? prev.projects : []).map((p) => [p?.id, p?.telegram]));
  return { ...next, projects: next.projects.map((p) => { if (!p || typeof p !== "object") return p; const { telegram: _drop, ...rest } = p; return old.get(p.id) ? { ...rest, telegram: old.get(p.id) } : rest; }) };
}

/** @param {{ service: ReturnType<typeof import("./bot.mjs").createTelegram> }} o */
export function createTelegramHttp({ service }) {
  /** Set (or with null remove) the telegram settings of a project in the user's config file; validated like any save. */
  function setConfig(pid, ctx, tg) {
    let user;
    try { user = readUserFile(); } catch { throw bad(400, "bad_request"); }
    const list = Array.isArray(user.projects) ? user.projects : [];
    const i = list.findIndex((p) => p && p.id === pid);
    if (i < 0) throw bad(400, "no_project");
    const projects = list.map((p, j) => { if (j !== i) return p; const { telegram: _old, ...rest } = p; return tg ? { ...rest, telegram: tg } : rest; });
    const next = { ...user, projects };
    const check = checkSettings(next);
    if (!check.ok) throw bad(400, "bad_request");
    ctx.writeConfig(next);
    reloadConfig();
  }
  const current = (pid) => getConfig().projects.find((p) => p.id === pid)?.telegram ?? null;

  /** @returns {Promise<{ status: number, body: object }>} */
  async function handle(method, route, body, ctx) {
    try {
      if (method === "GET" && route === "/api/telegram") return { status: 200, body: { projects: Object.fromEntries(getConfig().projects.map((p) => [p.id, service.status(p.id)])) } };
      if (method !== "POST") return { status: 405, body: { error: "bad_request" } };
      const pid = typeof body?.project === "string" ? body.project : "";
      if (!getConfig().projects.some((p) => p.id === pid)) throw bad(404, "no_project");
      if (route === "/api/telegram/connect") {
        const token = typeof body.token === "string" ? body.token.trim() : "";
        const me = await service.check(pid, token);
        const { events: _old, ...keep } = current(pid) ?? {}; // the old per-event toggles are gone (#104): drop them
        setConfig(pid, ctx, { ...keep, token });
        service.attach(pid, me);
        service.sync();
      } else if (route === "/api/telegram/code") {
        if (!current(pid)?.token) throw bad(400, "bad_request");
        service.newCode(pid);
      } else if (route === "/api/telegram/chat") {
        const cur = current(pid);
        const n = body.timeoutMin;
        if (!cur?.token || typeof body.enabled !== "boolean" || !(Number.isInteger(n) && n >= 1 && n <= MAX_TIMEOUT_MIN)) throw bad(400, "bad_request");
        const { events: _old, ...keep } = cur; // (#104) the old per-event toggles are dropped the next time the settings are written
        setConfig(pid, ctx, { ...keep, chat: { enabled: body.enabled, timeoutMin: n } });
      } else if (route === "/api/telegram/reset") {
        if (!current(pid)?.token) throw bad(400, "bad_request");
        service.resetAgent(pid);
      } else if (route === "/api/telegram/test") {
        await service.sendTest(pid);
      } else if (route === "/api/telegram/disconnect") {
        if (current(pid)) setConfig(pid, ctx, null);
        service.detach(pid);
      } else throw bad(404, "bad_request");
      return { status: 200, body: { ok: true, status: service.status(pid) } };
    } catch (e) {
      if (e.tgCode) return { status: e.status, body: { error: e.tgCode } };
      if (e instanceof TgError) return { status: e.code === 401 || e.code === 404 ? 400 : 502, body: { error: e.code === 0 ? "network" : e.code === 401 || e.code === 404 ? "token_invalid" : "failed" } };
      if (e.code === "bot_in_use" || e.code === "not_paired") return { status: 400, body: { error: e.code } };
      return { status: 500, body: { error: "failed" } }; // never e.message: it could carry a path or a token
    }
  }
  return { handle };
}
