// The Telegram Bot API over HTTPS (api.telegram.org only, node fetch, injectable for tests). The token is part of the URL Telegram
// requires, so this module never lets it out: errors carry the HTTP code and Telegram's description, never the URL or the token.
const HOST = "https://api.telegram.org";

/** An error from Telegram or the network: .code (Telegram's error_code, 0 = network), .description, .retryAfter (seconds, on 429). */
export class TgError extends Error {
  constructor(code, description, retryAfter = 0) { super(`telegram ${code}: ${description}`); this.code = code; this.description = description; this.retryAfter = retryAfter; }
}

/** @param {string} token @param {typeof fetch} [fetchImpl] */
export function createApi(token, fetchImpl = globalThis.fetch) {
  if (typeof token !== "string" || !/^\d{3,20}:[\w-]{20,100}$/.test(token)) throw new TgError(401, "malformed token");
  /** POST /bot<token>/<method> with a JSON body; resolves `result`, throws TgError. `signal` stops it (the poller). */
  async function call(method, params = {}, { timeoutMs = 15000, signal } = {}) {
    if (!/^[A-Za-z]+$/.test(method)) throw new TgError(400, "bad method");
    const timeout = AbortSignal.timeout(timeoutMs);
    let res, body;
    try {
      res = await fetchImpl(`${HOST}/bot${token}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error",
      });
      body = await res.json();
    } catch (e) {
      if (signal?.aborted) throw new TgError(0, "aborted");
      throw new TgError(0, "network"); // the original message may contain the URL
    }
    if (body && body.ok === true) return body.result;
    throw new TgError(Number(body?.error_code) || res?.status || 0, String(body?.description || "error").slice(0, 200), Number(body?.parameters?.retry_after) || 0);
  }
  return {
    call,
    getMe: () => call("getMe"),
    deleteWebhook: () => call("deleteWebhook"),
    getUpdates: (offset, signal, seconds = 25) => call("getUpdates", { offset, timeout: seconds, allowed_updates: ["message", "callback_query"] }, { timeoutMs: (seconds + 10) * 1000, signal }),
    /** `replyTo`: a message id of the chat this one answers (it is still sent when that message is gone). */
    sendMessage: (chat, text, keyboard, replyTo = null) => call("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...(keyboard ? { reply_markup: keyboard } : {}), ...(replyTo != null ? { reply_to_message_id: replyTo, allow_sending_without_reply: true } : {}) }),
    /** A reaction on a message: one emoji from Telegram's allowed list, or null to clear it. Callers treat a failure as harmless. */
    setReaction: (chat, id, emoji) => call("setMessageReaction", { chat_id: chat, message_id: id, reaction: emoji ? [{ type: "emoji", emoji }] : [] }),
    /** "typing…" in the chat for about 5 seconds. */
    sendChatAction: (chat, action = "typing") => call("sendChatAction", { chat_id: chat, action }),
    editMessage: (chat, id, text, keyboard = { inline_keyboard: [] }) => call("editMessageText", { chat_id: chat, message_id: id, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: keyboard }), // the keyboard is removed unless one is given
    answerCallback: (id, text) => call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text: text.slice(0, 190) } : {}) }),
    setMyCommands: (commands) => call("setMyCommands", { commands }), // the bot's "/" menu: [{ command, description }]
  };
}
