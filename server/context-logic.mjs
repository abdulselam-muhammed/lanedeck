// The pure rules of the session-context gauge: how big a main Claude Code session's context is, read row by row from its
// transcript, which warning level that is, and which alert a page or the Telegram bridge should give for it. No I/O here
// (server/context.mjs reads the files); tests/context.test.mjs drives it with small synthetic rows.
//
// What the transcript says (not documented by Claude Code, so every field is checked and a missing one gives no number):
//   * the context size is input_tokens + cache_read_input_tokens + cache_creation_input_tokens of the last main-chain
//     assistant response (rows of a subagent's side chain are skipped; several rows can share one message.id: one response);
//   * an auto-compaction is a row { type: "system", subtype: "compact_boundary", compactMetadata: { preTokens, postTokens } };
//     its preTokens is the size the session had when it compacted: the observed limit for that model;
//   * usage.cache_creation splits cache writes into ephemeral_5m_input_tokens and ephemeral_1h_input_tokens: a session that
//     wrote 1 h cache keeps its cache for an hour, else for 5 minutes.

export const LEVELS = ["ok", "info", "recommend", "warn", "critical"];
export const RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));
export const DEFAULT_CONTEXT = Object.freeze({ enabled: true, levels: Object.freeze({ info: 200000, recommend: 350000, warn: 500000 }), criticalPct: 85 });
/** The cache is called cold this long after its TTL ran out (the server's clock and the API's are not the same). */
export const COLD_MARGIN_MS = 2 * 60e3;
export const TTL_1H = 3600e3;
export const TTL_5M = 300e3;
/** A session whose last response is older than this gets no alert: it was left, not paused. */
export const ALERT_FRESH_MS = 12 * 3600e3;
/** The critical banner, dismissed for a session, comes back when the session grew by this share of its limit. */
export const BANNER_REGROW = 0.05;

const num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A fresh scan state of one transcript. */
export const newContextScan = () => ({ last: null, model: null, any1h: false, compact: null, autoPre: null });

/**
 * Feed one parsed transcript row into a scan state. Returns the compaction it was, as { model, preTokens, at }, or null.
 * Only what the gauge needs is kept: the last main-chain response's numbers, the model, whether any 1 h cache was written
 * and the newest compaction.
 */
export function feedRow(st, row) {
  if (!row || typeof row !== "object") return null;
  if (row.type === "system" && row.subtype === "compact_boundary") {
    const m = row.compactMetadata;
    const at = Date.parse(row.timestamp);
    if (!m || !num(m.preTokens) || m.preTokens === 0 || !Number.isFinite(at)) return null;
    st.compact = { model: st.model, preTokens: m.preTokens, postTokens: num(m.postTokens) ? m.postTokens : null, at };
    if (m.trigger === "auto") st.autoPre = m.preTokens; // this session's own limit: the best evidence for it
    // Only an automatic compaction shows where the limit is: a manual /compact can run at any size.
    return st.model && m.trigger === "auto" ? { model: st.model, preTokens: m.preTokens, at } : null;
  }
  if (row.type !== "assistant" || row.isSidechain) return null;
  const msg = row.message;
  if (!msg || typeof msg !== "object" || msg.model === "<synthetic>") return null; // Claude Code's own notes (an API error) carry no usage
  const u = msg.usage;
  if (!u || typeof u !== "object") return null;
  const cc = u.cache_creation;
  if (cc && typeof cc === "object" && num(cc.ephemeral_1h_input_tokens) && cc.ephemeral_1h_input_tokens > 0) st.any1h = true;
  const tokens = num(u.input_tokens) && num(u.cache_read_input_tokens) && num(u.cache_creation_input_tokens)
    ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : null;
  const at = Date.parse(row.timestamp);
  const id = typeof msg.id === "string" ? msg.id : null;
  const model = typeof msg.model === "string" && msg.model ? msg.model : null;
  // A response split over several rows (one per content block) is one response: a later row of the same id that lacks a
  // number keeps the one an earlier row gave.
  const same = st.last && id && st.last.id === id;
  st.last = {
    id,
    tokens: tokens ?? (same ? st.last.tokens : null),
    model: model ?? (same ? st.last.model : null),
    at: Number.isFinite(at) ? at : same ? st.last.at : null,
  };
  if (model) st.model = model;
  return null;
}

/** Split text into rows (a broken line is skipped). Only lines that can matter are parsed. */
export function feedText(st, text, onCompact = () => {}) {
  for (const line of text.split("\n")) {
    if (!line) continue;
    const isAssistant = line.includes('"type":"assistant"') && line.includes('"usage"');
    const isCompact = line.includes('"compact_boundary"');
    if (!isAssistant && !isCompact) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const c = feedRow(st, row);
    if (c) onCompact(c);
  }
  return st;
}

/** The context settings with every gap filled from the defaults (the config validates them; this only guards old files). */
export function contextSettings(c) {
  const d = DEFAULT_CONTEXT;
  const l = c?.levels ?? {};
  return {
    enabled: c?.enabled !== false,
    levels: { info: num(l.info) ? l.info : d.levels.info, recommend: num(l.recommend) ? l.recommend : d.levels.recommend, warn: num(l.warn) ? l.warn : d.levels.warn },
    criticalPct: num(c?.criticalPct) ? c.criticalPct : d.criticalPct,
  };
}

/** The level of a size: critical at criticalPct of the observed limit (whatever the token levels say), else the token levels. */
export function levelOf(tokens, limit, settings) {
  const s = contextSettings(settings);
  if (num(limit) && limit > 0 && tokens >= (limit * s.criticalPct) / 100) return "critical";
  if (tokens >= s.levels.warn) return "warn";
  if (tokens >= s.levels.recommend) return "recommend";
  if (tokens >= s.levels.info) return "info";
  return "ok";
}

/**
 * The `context` of a main session, or null when a field it needs is missing (the page then shows nothing: never a wrong number).
 *   scan   the scan state (feedRow)
 *   state  the session's state: "run" (mid-turn), "wait" (a subagent of its own works), "idle"
 *   limitOf(model) -> { preTokens, at } | null   the newest compaction seen on this machine for that model
 * -> { tokens, limit, pct, level, ttlMs, lastAt, coldCache, model }
 */
export function contextOf(scan, { state, now = Date.now(), settings, limitOf = () => null } = {}) {
  const last = scan?.last;
  if (!last || !num(last.tokens) || !Number.isFinite(last.at) || !last.model) return null;
  let tokens = last.tokens;
  // Compacted after its last response: the context is what the compaction left, if the row says so.
  if (scan.compact && scan.compact.at > last.at) {
    if (!num(scan.compact.postTokens)) return null;
    tokens = scan.compact.postTokens;
  }
  // The session's own last automatic compaction first, else the newest one of that model on this machine. A limit the
  // session is already past cannot be its limit (one model name runs with different windows), so it is dropped.
  const lim = limitOf(last.model);
  const own = num(scan.autoPre) && scan.autoPre > 0 ? scan.autoPre : null;
  let limit = own ?? (lim && num(lim.preTokens) && lim.preTokens > 0 ? lim.preTokens : null);
  if (limit && tokens >= limit) limit = null;
  const ttlMs = scan.any1h ? TTL_1H : TTL_5M;
  return {
    tokens,
    limit,
    pct: limit ? Math.round((tokens / limit) * 1000) / 1000 : null,
    level: levelOf(tokens, limit, settings),
    ttlMs,
    lastAt: last.at,
    coldCache: state === "idle" && now - last.at > ttlMs + COLD_MARGIN_MS,
    model: last.model,
  };
}

/**
 * The alert a session calls for now, given what was already said about it: { level } (a new, higher level), { cold: true }
 * (the quieter cold-cache note, once per idle stretch), or null. Only when the session is idle (never mid-task) and was
 * used within ALERT_FRESH_MS.
 *   said: { level: the highest level announced, cold: the lastAt the cold note was given for } (or undefined)
 */
export function nextAlert(session, said, now = Date.now()) {
  const c = session?.context;
  if (!c || session.state !== "idle" || now - c.lastAt > ALERT_FRESH_MS) return null;
  const top = said?.level && RANK[said.level] != null ? RANK[said.level] : 0;
  if (RANK[c.level] > top) return { level: c.level };
  if (c.coldCache && RANK[c.level] >= RANK.info && said?.cold !== c.lastAt) return { cold: true };
  return null;
}

/** Whether the critical banner shows for a session: critical now, announced (it reached critical while idle), and not dismissed (or grew again since). */
export function bannerShows(session, said, dismissedPct) {
  const c = session?.context;
  if (!c || c.level !== "critical" || said?.level !== "critical") return false;
  if (dismissedPct == null) return true;
  return c.pct != null && c.pct >= dismissedPct + BANNER_REGROW;
}

/** "412K", "1.2M": a short token count. */
export function shortTokens(n) {
  if (!num(n)) return "";
  if (n >= 1e6) return `${(Math.round(n / 1e5) / 10).toString()}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(Math.round(n));
}
