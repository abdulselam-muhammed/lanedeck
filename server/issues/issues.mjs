// The Issues page (/p/<project>/issues): the issues of the project's GitHub repo, one issue with its comments, and the ONE write
// lanedeck makes to GitHub: opening a new issue. Everything is read through the shared pieces, not a second client:
// `gh` (the user's own login, run with an argument array through server/mine/mine.mjs run), the ETag cache (server/ghcache.mjs:
// a 304 is free) and the hourly request budget (server/budget.mjs, owner "issues:<project>"). Nothing is polled: GitHub is only
// asked when the page asks us, and an identical question inside MEMO_MS is answered from memory.
//   GET  /api/p/:p/issues?state=open|closed|all&q=&label=a,b&assignee=me|login&author=me|login&page=N
//        { at, repo, items, total, page, perPage, hasMore, counts: { open, closed }, error }
//   GET  /api/p/:p/issues/labels      { labels: [{ name, color, description }], error }
//   GET  /api/p/:p/issues/:n[?page=N] { issue (with body), comments: { items, page, hasMore }, timeline, linked, error }
//   POST /api/p/:p/issues             { title, body?, labels? } -> 201 { ok, issue } | 4xx { error: { code, text } } (the only write)
// Every failure is { error: { code, text } }; the page turns the code into words (auth, scope, ratelimit, repo, ...).
import config from "../config.mjs";
import { refund, spend, usedUpText } from "../budget.mjs";
import { cachedGet } from "../ghcache.mjs";
import { run } from "../mine/mine.mjs";
import { PER_PAGE, buildList, cleanBody, failure, isRepo, linkedPrs, mapComment, mapIssue, mapTimeline, parseList, searchPath, validateCreate } from "./logic.mjs";

const MEMO_MS = 20e3;
const LABELS_MS = 120e3;
const FORCE_MS = 5e3;
const WRITE_GAP_MS = 2e3;
const MAX_BODY = 64 * 1024;
const MAX_ETAGS = 300;

/** The route for every project. `projectOf(pid)` gives the project's config (its repo); `gh(args)` and `now()` are injectable for tests. */
export function createIssues({ projectOf, gh = (args) => run(config.tools.gh, args), now = Date.now } = {}) {
  const state = new Map(); // pid -> { etags: Map, memo: Map, wroteAt, forcedAt }
  const of = (pid) => { let s = state.get(pid); if (!s) state.set(pid, (s = { etags: new Map(), memo: new Map(), wroteAt: 0, forcedAt: 0 })); return s; };
  const who = (pid) => `issues:${pid}`;

  /** One cached GET -> { body } | { error }. */
  async function get(pid, path) {
    const s = of(pid);
    let last = { code: 0, out: "", err: "" };
    const exec = async (args) => { last = await gh(args); return { err: last.code === 0 ? null : (last.err || `exit ${last.code}`), out: last.out }; };
    const r = await cachedGet({ exec, spend: () => spend(1, who(pid)), refund: () => refund(1, who(pid)), etags: s.etags, url: path });
    if (s.etags.size > MAX_ETAGS) s.etags.delete(s.etags.keys().next().value);
    if (r.body !== undefined) return { body: r.body };
    if (r.denied) return { error: { code: "budget", text: usedUpText() } };
    const f = failure(last.err, last.out);
    return { error: { code: f.code, text: f.text } };
  }

  /** Remember an answer for MEMO_MS (errors are not remembered). */
  async function memo(pid, key, ttl, force, make) {
    const s = of(pid);
    const hit = s.memo.get(key);
    if (hit && !force && now() - hit.at < ttl) return hit.value;
    const value = await make();
    if (!value.error) { s.memo.delete(key); s.memo.set(key, { at: now(), value }); if (s.memo.size > 60) s.memo.delete(s.memo.keys().next().value); }
    return value;
  }

  async function list(pid, repo, f, force) {
    return memo(pid, `list|${searchPath(repo, f)}`, MEMO_MS, force, async () => {
      // The other states' counts come from one-row searches (their totals), in parallel with the list itself.
      const others = ["open", "closed"].filter((x) => x !== f.state);
      const [main, ...rest] = await Promise.all([get(pid, searchPath(repo, f)), ...others.map((x) => get(pid, searchPath(repo, f, { state: x, page: 1, perPage: 1 })))]);
      if (main.error) return { error: main.error };
      const counts = {};
      others.forEach((x, i) => { counts[x] = rest[i].error ? null : Number(rest[i].body?.total_count) || 0; });
      return { at: now(), repo, ...buildList(main.body, f, counts) };
    });
  }

  async function labels(pid, repo, force) {
    return memo(pid, "labels", LABELS_MS, force, async () => {
      const r = await get(pid, `repos/${repo}/labels?per_page=100`);
      if (r.error) return { error: r.error };
      return { labels: (Array.isArray(r.body) ? r.body : []).filter((l) => l?.name).map((l) => ({ name: String(l.name), color: /^[0-9a-f]{6}$/i.test(l.color || "") ? l.color : "888888", description: String(l.description || "").slice(0, 200) })) };
    });
  }

  async function detail(pid, repo, n, page, force) {
    return memo(pid, `issue|${n}|${page}`, MEMO_MS, force, async () => {
      const base = `repos/${repo}/issues/${n}`;
      const [issue, comments, timeline] = await Promise.all([
        get(pid, base),
        get(pid, `${base}/comments?per_page=${PER_PAGE}&page=${page}`),
        page === 1 ? get(pid, `${base}/timeline?per_page=100`) : Promise.resolve({ body: [] }),
      ]);
      if (issue.error) return { error: issue.error.code === "repo" ? { ...issue.error, code: "notfound" } : issue.error };
      const total = Number(issue.body?.comments) || 0;
      const events = timeline.error ? [] : mapTimeline(timeline.body);
      return {
        at: now(), repo,
        issue: { ...mapIssue(issue.body), body: cleanBody(issue.body?.body), isPr: !!issue.body?.pull_request },
        comments: { items: comments.error ? [] : (Array.isArray(comments.body) ? comments.body : []).map(mapComment), page, hasMore: page * PER_PAGE < total, error: comments.error || null },
        timeline: events,
        linked: linkedPrs(events),
        timelineError: timeline.error || null,
      };
    });
  }

  /** The POST: `gh api -X POST` with -f fields (never a shell string), then the new issue. */
  async function create(pid, repo, v) {
    if (!spend(1, who(pid))) return { status: 429, error: { code: "budget", text: usedUpText() } };
    const args = ["api", "-i", "-X", "POST", `repos/${repo}/issues`, "-f", `title=${v.title}`];
    if (v.body) args.push("-f", `body=${v.body}`);
    for (const l of v.labels) args.push("-f", `labels[]=${l}`);
    const r = await gh(args);
    const out = String(r.out || "");
    const i = out.search(/\r?\n\r?\n/);
    let body = null;
    try { body = JSON.parse((i < 0 ? out : out.slice(i)).trim()); } catch { /* error answer */ }
    if (r.code === 0 && body?.number) {
      of(pid).memo.clear();
      return { status: 201, ok: true, issue: { ...mapIssue(body), body: cleanBody(body.body) } };
    }
    refund(1, who(pid)); // nothing was created: give the call back
    const f = failure(r.err, out, true);
    return { status: f.code === "invalid" ? 422 : f.code === "scope" || f.code === "auth" ? 403 : 502, error: { code: f.code, text: f.text } };
  }

  const readBody = (req) => new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); resolve(null); } else parts.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8") || "{}")); } catch { resolve(null); } });
    req.on("error", () => resolve(null));
  });
  const reply = (res, code, body) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(body));
  };

  return {
    list, detail, labels, create,
    /** /api/issues, /api/issues/labels, /api/issues/<n>. `pid` is the project of the URL. */
    async handle(req, res, url, pid) {
      const m = /^\/api\/issues(?:\/(labels|\d{1,9}))?$/.exec(url.pathname);
      if (!m) return false;
      const P = projectOf(pid);
      if (!P) return reply(res, 404, { error: { code: "unknown-project", text: "unknown project" } }), true;
      const sub = m[1] || "";
      const write = req.method === "POST" && sub === "";
      if (req.method !== "GET" && !write) return reply(res, 405, { error: { code: "method", text: "method not allowed" } }), true;
      if (!isRepo(P.repo)) return reply(res, 200, { repo: P.repo || null, items: [], error: { code: "norepo", text: "no repo configured for this project" } }), true;
      const s = of(pid);
      const force = url.searchParams.has("refresh") && now() - s.forcedAt > FORCE_MS;
      if (force) s.forcedAt = now();
      if (write) {
        // A JSON body is required, which a plain HTML form cannot send (the guard already refused foreign origins).
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return reply(res, 415, { error: { code: "bad-body", text: "application/json required" } }), true;
        const body = await readBody(req);
        const v = validateCreate(body);
        if (!v.ok) return reply(res, 400, { error: { code: v.error, text: v.error } }), true;
        if (now() - s.wroteAt < WRITE_GAP_MS) return reply(res, 429, { error: { code: "too-fast", text: "wait a moment" } }), true;
        s.wroteAt = now();
        const r = await create(pid, P.repo, v.value);
        const { status, ...rest } = r;
        return reply(res, status, rest), true;
      }
      if (sub === "labels") return reply(res, 200, await labels(pid, P.repo, force)), true;
      if (sub) {
        const page = /^\d{1,3}$/.test(url.searchParams.get("page") ?? "1") ? Number(url.searchParams.get("page") ?? "1") : 0;
        if (page < 1 || page > 100) return reply(res, 400, { error: { code: "bad-page", text: "bad page" } }), true;
        return reply(res, 200, await detail(pid, P.repo, Number(sub), page, force)), true;
      }
      const f = parseList(url.searchParams);
      if (!f.ok) return reply(res, 400, { error: { code: f.error, text: f.error } }), true;
      return reply(res, 200, await list(pid, P.repo, f.value, force)), true;
    },
  };
}
