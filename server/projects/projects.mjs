// The Projects page (/p/<project>/projects): the GitHub Projects (v2) boards of the project's repo, and four small writes to them.
// Everything goes through the shared pieces, not a second client: `gh api graphql` (the user's own login, an argument array through
// server/mine/mine.mjs run, user input only as -f/-F variables), the hourly request budget (server/budget.mjs, owner
// "projects:<project>") and a short memory per question (GraphQL has no ETags). Nothing is polled: GitHub is asked only when the
// page asks, and a write forgets what was remembered.
//   GET  /api/p/:p/projects                 { at, repo, owner, projects: [{ id, number, title, description, closed, url, items, linked }], error }
//   GET  /api/p/:p/projects/search?q=       { items: [{ number, title, state, isPr }], error }   open issues/PRs of THIS repo
//   GET  /api/p/:p/projects/:id[?refresh=1] { at, project, fields, items, total, truncated, error }   (items capped at MAX_ITEMS)
//   POST /api/p/:p/projects                 { title }                          createProjectV2 + linkProjectV2ToRepository
//   POST /api/p/:p/projects/:id/move        { itemId, fieldId, optionId }      updateProjectV2ItemFieldValue (single select)
//   POST /api/p/:p/projects/:id/items       { number } | { title }             addProjectV2ItemById (this repo only) | addProjectV2DraftIssue
// Writes are POST with a JSON body only, local-only and CSRF-checked; no deletes. A failure is { error: { code, text, fix? } }; a
// token without the project scopes is code "scope" with fix "gh auth refresh -s project,read:project".
import config from "../config.mjs";
import { refund, spend, usedUpText } from "../budget.mjs";
import { run } from "../mine/mine.mjs";
import { MAX_ITEMS, M_ADD, M_CREATE, M_DRAFT, M_LINK, M_MOVE, Q_LIST, Q_NODE, Q_PROJECT, Q_SEARCH, buildList, buildProject, candidateQuery, failure, gqlArgs, isId, isRepo, mapCandidates, mapProject, statusOf, validateAdd, validateCreate, validateMove } from "./logic.mjs";

const MEMO_MS = 30e3;
const FORCE_MS = 4e3;
const CREATE_GAP_MS = 2e3;
const MAX_BODY = 8 * 1024;

/** The route for every project. `projectOf(pid)` gives the project's config (its repo); `gh`, `now`, `isLocal` and `writeGuard` are injectable for tests. */
export function createProjects({ projectOf, gh = (args) => run(config.tools.gh, args), now = Date.now, isLocal = () => false, writeGuard = () => [403, "writes are off"] } = {}) {
  const state = new Map(); // pid -> { memo: Map, meta, forcedAt, createdAt }
  const of = (pid) => { let s = state.get(pid); if (!s) state.set(pid, (s = { memo: new Map(), meta: null, forcedAt: 0, createdAt: 0 })); return s; };
  const who = (pid) => `projects:${pid}`;

  /** One GraphQL call -> { data } | { error }. Costs one request of the budget (given back when GitHub was never reached). */
  async function gql(pid, query, vars, ints) {
    if (!spend(1, who(pid))) return { error: { code: "budget", text: usedUpText() } };
    const r = await gh(gqlArgs(query, vars, ints));
    let j = null;
    try { j = JSON.parse(String(r.out || "")); } catch { /* an error text */ }
    if (r.code === 0 && j?.data && !(j.errors?.length && !Object.values(j.data).some(Boolean))) return { data: j.data, errors: j.errors || null };
    const f = failure(r.err || "", r.out || "");
    if (f.code === "nogh" || f.code === "network") refund(1, who(pid));
    return { error: f };
  }

  /** Remember an answer for MEMO_MS (errors are not remembered). */
  async function memo(pid, key, force, make) {
    const s = of(pid);
    const hit = s.memo.get(key);
    if (hit && !force && now() - hit.at < MEMO_MS) return hit.value;
    const value = await make();
    if (!value.error) { s.memo.delete(key); s.memo.set(key, { at: now(), value }); if (s.memo.size > 40) s.memo.delete(s.memo.keys().next().value); }
    return value;
  }
  const split = (repo) => { const [o, n] = repo.split("/"); return { o, n }; };

  async function list(pid, repo, force) {
    return memo(pid, "list", force, async () => {
      const { o, n } = split(repo);
      const r = await gql(pid, Q_LIST, { o, n });
      if (r.error) return { error: r.error };
      const b = buildList(r.data);
      if (!b) return { error: { code: "notfound", text: "repository not found" } };
      of(pid).meta = b.meta;
      return { at: now(), repo, owner: { login: b.meta.ownerLogin, type: b.meta.ownerType }, projects: b.projects };
    });
  }

  /** A project must be one the list shows (linked to this repo or owned by its owner): a write never reaches any other. */
  async function known(pid, repo, id) {
    const l = await list(pid, repo, false);
    if (l.error) return l;
    return l.projects.some((p) => p.id === id) ? { ok: true } : { error: { code: "notfound", text: "unknown project" } };
  }

  async function project(pid, repo, id, force) {
    return memo(pid, `project|${id}`, force, async () => {
      const k = await known(pid, repo, id);
      if (k.error) return { error: k.error };
      let first = null;
      const items = [];
      let after = "";
      let more = false;
      for (let page = 0; page * 100 < MAX_ITEMS; page++) {
        const r = await gql(pid, Q_PROJECT, { id, ...(after ? { after } : {}) });
        if (r.error) return { error: r.error };
        const node = r.data?.node;
        if (!node || !isId(node.id)) return { error: { code: "notfound", text: "project not found" } };
        first ??= node;
        items.push(...(node.items?.nodes || []).filter(Boolean));
        more = !!node.items?.pageInfo?.hasNextPage;
        after = node.items?.pageInfo?.endCursor || "";
        if (!more || !after) { more = false; break; }
      }
      const b = buildProject(first, items.slice(0, MAX_ITEMS), more || items.length > MAX_ITEMS);
      return b ? { at: now(), repo, ...b } : { error: { code: "notfound", text: "project not found" } };
    });
  }

  async function search(pid, repo, q) {
    const r = await gql(pid, Q_SEARCH, { q: candidateQuery(repo, q) });
    return r.error ? { error: r.error } : { items: mapCandidates(r.data) };
  }

  const fail = (e) => ({ status: statusOf(e.code), error: e });

  async function create(pid, repo, v) {
    let meta = of(pid).meta;
    if (!meta) { const l = await list(pid, repo, true); if (l.error) return fail(l.error); meta = of(pid).meta; }
    if (!meta?.ownerId || !meta.repoId) return fail({ code: "notfound", text: "repository not found" });
    const made = await gql(pid, M_CREATE, { owner: meta.ownerId, title: v.title });
    if (made.error) return fail(made.error);
    const p = made.data?.createProjectV2?.projectV2;
    if (!p || !isId(p.id)) return fail({ code: "failed", text: "GitHub did not return the new project" });
    of(pid).memo.clear();
    const linked = await gql(pid, M_LINK, { project: p.id, repo: meta.repoId });
    if (linked.error) return { status: 502, error: { ...linked.error, code: "link-failed", project: mapProject(p, false) } }; // created but not linked: the page says so
    return { status: 201, ok: true, project: mapProject(p, true) };
  }

  async function move(pid, repo, id, v) {
    const k = await known(pid, repo, id);
    if (k.error) return fail(k.error);
    const r = await gql(pid, M_MOVE, { project: id, item: v.itemId, field: v.fieldId, option: v.optionId });
    if (r.error) return fail(r.error);
    of(pid).memo.delete(`project|${id}`);
    return { status: 200, ok: true };
  }

  async function add(pid, repo, id, v) {
    const k = await known(pid, repo, id);
    if (k.error) return fail(k.error);
    let r;
    if (v.number) {
      // The node id comes from a lookup inside THIS repo, so an item of another repository can never be added.
      const { o, n } = split(repo);
      const found = await gql(pid, Q_NODE, { o, n }, { num: v.number });
      if (found.error) return fail(found.error);
      const node = found.data?.repository?.issueOrPullRequest;
      if (!node || !isId(node.id)) return fail({ code: "notfound", text: "no such issue or pull request in this repository" });
      r = await gql(pid, M_ADD, { project: id, content: node.id });
      if (r.error) return fail(r.error);
      of(pid).memo.delete(`project|${id}`);
      return { status: 201, ok: true, itemId: r.data?.addProjectV2ItemById?.item?.id || null };
    }
    r = await gql(pid, M_DRAFT, { project: id, title: v.title });
    if (r.error) return fail(r.error);
    of(pid).memo.delete(`project|${id}`);
    return { status: 201, ok: true, itemId: r.data?.addProjectV2DraftIssue?.projectItem?.id || null };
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
  const err = (res, code, c) => reply(res, code, { error: { code: c, text: c } });

  return {
    list, project, search, create, move, add,
    /** /api/projects[...]: `url` is already the project-scoped path; `pid` is the project of the URL. False for any other path. */
    async handle(req, res, url, pid) {
      const m = /^\/api\/projects(?:\/([A-Za-z0-9_-]{1,100}))?(?:\/(move|items))?$/.exec(url.pathname);
      if (!m) return false;
      const P = projectOf(pid);
      if (!P) return err(res, 404, "unknown-project"), true;
      const [, id, sub] = m;
      const write = req.method === "POST";
      if (req.method !== "GET" && !write) return err(res, 405, "method"), true;
      if (!isRepo(P.repo)) return reply(res, 200, { repo: P.repo || null, projects: [], error: { code: "norepo", text: "no repo configured for this project" } }), true;
      const s = of(pid);
      if (write) {
        // Local-only, then the Settings write guard (same origin and the CSRF token), then JSON only.
        if (!isLocal(req)) return err(res, 403, "local-only"), true;
        const refused = writeGuard(req);
        if (refused) return reply(res, refused[0], { error: { code: "not-allowed", text: String(refused[1]) } }), true;
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return err(res, 415, "bad-body"), true;
        if ((id && !sub) || (!id && sub)) return err(res, 405, "method"), true;
        const body = await readBody(req);
        let r;
        if (!id) {
          const v = validateCreate(body);
          if (!v.ok) return err(res, 400, v.error), true;
          if (now() - s.createdAt < CREATE_GAP_MS) return err(res, 429, "too-fast"), true;
          s.createdAt = now();
          r = await create(pid, P.repo, v.value);
        } else if (sub === "move") {
          const v = validateMove(body);
          if (!v.ok) return err(res, 400, v.error), true;
          r = await move(pid, P.repo, id, v.value);
        } else {
          const v = validateAdd(body);
          if (!v.ok) return err(res, 400, v.error), true;
          r = await add(pid, P.repo, id, v.value);
        }
        const { status, ...rest } = r;
        return reply(res, status, rest), true;
      }
      const force = url.searchParams.has("refresh") && now() - s.forcedAt > FORCE_MS;
      if (force) s.forcedAt = now();
      if (sub) return err(res, 405, "method"), true;
      if (!id) return reply(res, 200, await list(pid, P.repo, force)), true;
      if (id === "search") return reply(res, 200, await search(pid, P.repo, url.searchParams.get("q") ?? "")), true;
      return reply(res, 200, await project(pid, P.repo, id, force)), true;
    },
  };
}
