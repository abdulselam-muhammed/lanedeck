// "I got your message" in Telegram without a placeholder message (#104): a 👀 reaction on the user's message and the "typing…" chat
// action, refreshed while the work runs; when it ends the reaction becomes 👍 (done) or 😢 (failed), or is cleared. Every call is best
// effort: an older chat or bot that cannot react (REACTION_INVALID, 400) must never break the answer.
export const TYPING_MS = 4000; // Telegram shows "typing…" for about 5 seconds
export const REACT = Object.freeze({ seen: "👀", ok: "👍", fail: "😢" }); // all three are in Telegram's allowed reaction list

/**
 * Start acknowledging message `messageId` of `chatId`. Returns { react(emoji | null), stop() }: react() calls are chained so a late
 * 👀 can never overwrite the final 👍; stop() ends the typing refresh.
 */
export function startAck(api, chatId, messageId, { typingMs = TYPING_MS } = {}) {
  const quiet = (fn) => Promise.resolve().then(fn).catch(() => {});
  let chain = Promise.resolve();
  const react = (emoji) => (messageId == null ? Promise.resolve() : (chain = chain.then(() => quiet(() => api.setReaction(chatId, messageId, emoji)))));
  const typing = () => void quiet(() => api.sendChatAction(chatId, "typing"));
  void react(REACT.seen);
  typing();
  const timer = setInterval(typing, typingMs);
  timer.unref?.();
  return { react, stop: () => clearInterval(timer) };
}
