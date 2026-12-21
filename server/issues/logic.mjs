// The pure rules of the Issues page (/p/<project>/issues): which questions the page may ask GitHub, how a GitHub answer becomes
// a row, and what an "open an issue" request must look like. No I/O here; tests/issues.test.mjs drives it with recorded-style
// fixtures. server/issues/issues.mjs does the reading through the shared gh helpers, cache and budget.

export const PER_PAGE = 30;
export const MAX_PAGE = 34; // GitHub's search never goes beyond its first 1000 results
export const LIMITS = { title: 256, body: 12000, labels: 10, label: 50, q: 200, shownBody: 60000 };

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** True for "owner/name". */
export const isRepo = (s) => typeof s === "string" && REPO.test(s);

/**
 * The list question from the URL: ?state=open|closed|all &q= &label=a,b &assignee=me|login &author=me|login &page=
 * -> { ok: true, value: { state, q, labels, assignee, author, page } } or { ok: false, error: "<code>" }.
 * "me" stays "me" (the search turns it into @me, so the server never needs to know the login).
 */
export function parseList(params) {
  const get = (k) => (params.get(k) ?? "").trim();
  const state = get("state") || "open";
  if (!["open", "closed", "all"].includes(state)) return { ok: false, error: "bad-state" };
  // Free text only: "key:value" words are dropped, so the search can never leave the project's repository.
  // eslint-disable-next-line no-control-regex
  const q = get("q").replace(/[\u0000-\u001f\u007f]/g, " ").split(/\s+/).filter((w) => w && !/^-?[A-Za-z_]+:/.test(w)).join(" ").slice(0, LIMITS.q);
  const labels = get("label") ? get("label").split(",").map((x) => x.trim()).filter(Boolean) : [];
  if (labels.length > LIMITS.labels || labels.some((l) => l.length > LIMITS.label || CONTROL.test(l) || /["\\]/.test(l))) return { ok: false, error: "bad-label" };
  const who = (k) => {
    const v = get(k);
    return v === "" || v === "me" || LOGIN.test(v) ? v : null;
  };
  const assignee = who("assignee"), author = who("author");
  if (assignee === null || author === null) return { ok: false, error: "bad-user" };
  const pageRaw = get("page") || "1";
  const page = /^\d{1,3}$/.test(pageRaw) ? Number(pageRaw) : 0;
  if (page < 1 || page > MAX_PAGE) return { ok: false, error: "bad-page" };
  return { ok: true, value: { state, q, labels, assignee, author, page } };
}

/** The GitHub search string for a repo and a parsed list question (state overridable, for the other state's count). */
export function searchQuery(repo, f, state = f.state) {
  const parts = [`repo:${repo}`, "is:issue"];
  if (state !== "all") parts.push(`is:${state}`);
  for (const l of f.labels) parts.push(`label:"${l}"`);
  if (f.assignee) parts.push(`assignee:${f.assignee === "me" ? "@me" : f.assignee}`);
  if (f.author) parts.push(`author:${f.author === "me" ? "@me" : f.author}`);
  if (f.q) parts.push(f.q);
  return parts.join(" ");
}

/** The REST path of one search page. Newest activity first, unless there is free text (then best match). */
export function searchPath(repo, f, { state = f.state, page = f.page, perPage = PER_PAGE } = {}) {
  const sort = f.q ? "" : "&sort=updated&order=desc";
  return `search/issues?q=${encodeURIComponent(searchQuery(repo, f, state))}${sort}&per_page=${perPage}&page=${page}`;
}

const login = (u) => (u && typeof u.login === "string" ? u.login : null);
const isBot = (u) => !!u && (u.type === "Bot" || /\[bot\]$/i.test(login(u) || ""));
const labelOf = (l) => (typeof l === "string" ? { name: l, color: "888888" } : { name: String(l?.name ?? ""), color: /^[0-9a-f]{6}$/i.test(l?.color || "") ? l.color : "888888" });
const iso = (s) => (typeof s === "string" && !Number.isNaN(Date.parse(s)) ? s : null);

/** One issue row from a REST issue (search result or single issue); the body is not part of it. */
export function mapIssue(x) {
  return {
    number: x.number,
    title: String(x.title ?? ""),
    state: x.state === "closed" ? "closed" : "open",
    stateReason: x.state_reason || null,
    author: login(x.user),
    bot: isBot(x.user),
    assignees: (x.assignees || []).map(login).filter(Boolean),
    labels: (x.labels || []).map(labelOf).filter((l) => l.name),
    comments: Number(x.comments) || 0,
    created: iso(x.created_at),
    updated: iso(x.updated_at),
    closed: iso(x.closed_at),
    milestone: x.milestone?.title ? String(x.milestone.title) : null,
    locked: !!x.locked,
    url: String(x.html_url || ""),
  };
}

/** The text shown for a body: HTML comments (issue templates are full of them) removed, and capped. */
export function cleanBody(s) {
  return String(s ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n?/g, "\n").trim().slice(0, LIMITS.shownBody);
}

/** The page's list answer from one search answer. `counts` is { open, closed } with null for a count that could not be read. */
export function buildList(search, f, counts) {
  const items = (search?.items || []).filter((x) => x && x.number && !x.pull_request).map(mapIssue);
  const total = Number(search?.total_count) || 0;
  const c = { open: counts?.open ?? null, closed: counts?.closed ?? null };
  if (f.state !== "all") c[f.state] = total;
  return { items, total, page: f.page, perPage: PER_PAGE, hasMore: f.page * PER_PAGE < Math.min(total, MAX_PAGE * PER_PAGE), counts: c, incomplete: !!search?.incomplete_results };
}

/** One comment. */
export function mapComment(c) {
  const at = iso(c.created_at), up = iso(c.updated_at);
  return { id: Number(c.id) || 0, author: login(c.user), bot: isBot(c.user), at, edited: up && up !== at ? up : null, body: cleanBody(c.body), assoc: c.author_association || null, url: String(c.html_url || "") };
}

const EVENTS = new Set(["labeled", "unlabeled", "assigned", "unassigned", "closed", "reopened", "milestoned", "demilestoned", "renamed", "cross-referenced"]);

/** The "what happened" lines of a timeline (comments are fetched on their own and left out here). */
export function mapTimeline(events) {
  const out = [];
  for (const e of events || []) {
    if (!e || !EVENTS.has(e.event)) continue;
    const row = { type: e.event, by: login(e.actor), at: iso(e.created_at) };
    if (e.label) row.label = labelOf(e.label);
    if (e.assignee) row.assignee = login(e.assignee);
    if (e.milestone?.title) row.milestone = String(e.milestone.title);
    if (e.rename) row.rename = { from: String(e.rename.from ?? ""), to: String(e.rename.to ?? "") };
    if (e.event === "closed" && e.state_reason) row.reason = e.state_reason;
    if (e.event === "cross-referenced") {
      const s = e.source?.issue;
      if (!s?.number) continue;
      row.ref = { number: s.number, title: String(s.title ?? ""), url: String(s.html_url || ""), state: s.pull_request?.merged_at ? "merged" : s.state === "closed" ? "closed" : "open", pr: !!s.pull_request, repo: s.repository?.full_name || null };
      row.by = login(e.actor) || login(s.user);
      row.at = row.at || iso(s.created_at);
    }
    out.push(row);
  }
  return out;
}

/** Pull requests that mention the issue, newest first, from the timeline rows (cheap: no extra call). */
export const linkedPrs = (timeline) => {
  const seen = new Map();
  for (const r of timeline) if (r.ref?.pr && !seen.has(r.ref.number)) seen.set(r.ref.number, r.ref);
  return [...seen.values()].sort((a, b) => b.number - a.number).slice(0, 6);
};

/**
 * Validates an "open an issue" request body -> { ok: true, value: { title, body, labels } } or { ok: false, error: "<code>" }.
 * Title 1..256 characters on one line; body optional, at most LIMITS.body; at most 10 labels of at most 50 characters.
 */
export function validateCreate(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, error: "bad-body" };
  if (typeof b.title !== "string") return { ok: false, error: "title-required" };
  // eslint-disable-next-line no-control-regex
  const title = b.title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!title) return { ok: false, error: "title-required" };
  if (title.length > LIMITS.title) return { ok: false, error: "title-long" };
  if (b.body != null && typeof b.body !== "string") return { ok: false, error: "body-bad" };
  // eslint-disable-next-line no-control-regex
  const body = String(b.body ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (body.length > LIMITS.body) return { ok: false, error: "body-long" };
  let labels = [];
  if (b.labels != null) {
    if (!Array.isArray(b.labels) || b.labels.length > LIMITS.labels) return { ok: false, error: "labels-bad" };
    labels = b.labels.map((l) => (typeof l === "string" ? l.trim() : null));
    if (labels.some((l) => !l || l.length > LIMITS.label || CONTROL.test(l))) return { ok: false, error: "labels-bad" };
    labels = [...new Set(labels)];
  }
  return { ok: true, value: { title, body, labels } };
}

/**
 * Why a gh call failed, as a code the page turns into a hint: auth | scope | ratelimit | nogh | repo | disabled | invalid |
 * network | failed. `write` says the call was the "open an issue" POST (a 403 or 404 there means the token may not write issues).
 * `text` is gh's stderr, `out` what it printed (an HTTP head and JSON body when the failure was an HTTP answer).
 */
export function failure(text, out = "", write = false) {
  const status = Number((/^HTTP\/[\d.]+\s+(\d+)/m.exec(out) || [])[1] || (/\(HTTP (\d{3})\)/.exec(text) || [])[1] || 0);
  let msg = "";
  const i = String(out).search(/\r?\n\r?\n/);
  if (i >= 0) { try { msg = String(JSON.parse(out.slice(i).trim()).message || ""); } catch { /* not JSON */ } }
  const all = `${text} ${msg}`;
  let code = "failed";
  if (/ENOENT|not recognized|cannot find|spawn .* (failed|ENOENT)/i.test(all) && !status) code = "nogh";
  else if (status === 401 || /auth login|not logged|bad credentials/i.test(all)) code = "auth";
  else if ((status === 403 || status === 429) && /rate limit|abuse|secondary/i.test(all)) code = "ratelimit";
  else if (status === 410 || /issues are disabled/i.test(all)) code = "disabled";
  else if (status === 422) code = write ? "invalid" : "repo"; // a search for an unreachable repository is a 422
  else if (status === 403 || /not accessible|requires the .* scope|must have .* access/i.test(all)) code = "scope";
  else if (status === 404) code = write ? "scope" : "repo";
  else if (/resolve host|ENOTFOUND|network|timeout|timed out|ECONN/i.test(all)) code = "network";
  return { code, text: (msg || String(text).trim().split(/\r?\n/).filter(Boolean).pop() || "GitHub did not answer").slice(0, 300), status };
}
