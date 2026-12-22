// lanedeck — one process, bound to the configured host (127.0.0.1 by default).
//
//   npm run build && npm start      production (recommended for daily use)
//   npm run dev                     development, with hot reload
//
// Why a small custom server and not Next route handlers: the data side keeps state for the
// whole life of the process (fs.watch on the inbox, the snapshot cache, the incremental
// transcript scan, the per-agent progress high-water marks, the default-branch check every minute, the SSE
// clients). Route handlers can be loaded more than once (dev reloads, separate bundles), which
// would duplicate the watchers and timers and split the caches. Here they live once, in
// server/inbox.mjs, and the API shapes stay exactly as before:
//   GET /api/config        the public part of the config (project, ui, profile): no paths, no hosts
//   /api/settings, /api/settings/csrf (the token alone), /api/devices[/test], /api/projects/detect   the settings page (server/settings.mjs): local-only, CSRF-protected writes
//   Project routes: /api/p/<project>/{snapshot,branch,events,prs/...}; the old /api/{snapshot,branch,events,prs/...} are aliases of the FIRST project.
//   GET /api/p/:p/snapshot the project's inbox files + its live agents (cached, rebuilt on every change; ETag); ?files=1: only the files and
//                          the content languages (the all-projects inbox)
//   GET /api/p/:p/branch[?pull=1]  our last pull of origin/<defaultBranch> vs the branch on GitHub
//   GET /api/p/:p/events   SSE, the one live channel of a tab: snapshot, inbox, agents, ci.runners, branch, notify.*, ping; with ?m=1 also the
//                          machine-wide topics m.hello, m.agents, m.load, m.machine, m.tr (server/live/machine.mjs), so a tab holds ONE stream
//   GET /api/agents        the agents of EVERY project under ~/.claude/projects (agents.windowHours, default 48 h, capped), each tagged with its project or "other"; `hidden`: ids hidden from the list.
//                          Lean: only the fields the board, the table and the notifier read (server/live/machine.mjs BOARD_FIELDS), with an ETag (304
//                          when unchanged); `?full=1` gives every field. The pages get this list pushed on their live channel and poll it only while that is down.
//   GET /api/agents/:id    one agent with every field (its recent tool calls, its plan's items...): an agent's page asks for it, the list never carries it
//   GET /api/live/sub?c=&add=&del=   the topics of a page's live channel (agents board, full load, counters, an agent's transcript): server/live/machine.mjs
//   POST /api/agents/:id/focus  bring the window that runs the agent's Claude Code session forward (best effort, read-only toward processes; server/focus.mjs)
//   GET  /api/agents/:id/transcript[?after=|before=<byte>]  the agent's steps for its live view in lanedeck (local-only; server/transcript.mjs)
//   POST /api/agents/hidden  { action: hide|unhide|unhideAll, ids } -> the hidden list in <config folder>/hidden-agents.json (local-only, CSRF; Claude Code files untouched)
//   GET/POST /api/agents/removed  { action: remove|restore, id, name? } -> sessions removed from lanedeck, <config folder>/removed-sessions.json (local-only, CSRF; transcripts untouched)
//   GET /api/machine       per-project counters for the machine overview + the shared GitHub budget (ETag; pushed as m.machine)
//   GET /api/skills        the plugin skills (plugin/skills/*/SKILL.md: name, description, body), read on every call; ETag
//   GET /api/ci/*          the CI runners panel (server/ci/http.mjs): read-only, same process and port
//   WS  /api/ci/ws         the panel's one live channel (server/ci/live.mjs); every other upgrade is Next's own
//   GET /api/load          machine load: CPU/RAM/disk, grouped processes, WSL docker, ETA (server/load/load.mjs): read-only
//   GET /api/prs/*, WS /api/prs/ws   the PR control board (server/prs/board.mjs): read-only
//   GET /api/p/:p/notify   the Inbox's GitHub tab (server/notify/notify.mjs): read-only on GitHub; POST .../notify/read keeps the local read state;
//                          POST .../notify/archive and .../notify/restore keep the local archive (nothing is written to GitHub);
//                          the rows also ride the SSE channel (notify.data / notify.state), so the pages do not poll this
//   GET /api/p/:p/issues[/:n|/labels], POST /api/p/:p/issues   the repo's issues and opening one (server/issues/issues.mjs)
//   GET/POST /api/p/:p/projects[/:id[/move|items]]  GitHub Projects (v2) boards of the repo and four guarded writes (server/projects/projects.mjs)
//   GET /api/p/:p/mine     "Your work": your issues, your PRs (from the board), what is asked of you (server/mine/mine.mjs): read-only
//   GET /api/p/:p/git/graph?skip&limit&ref&layout=1   the Git graph (server/git/graph.mjs): commits newest first (--topo-order), refs, head, WIP counts, hasMore; layout=1 adds the lane rows (server/git/layout.mjs)
//   GET /api/p/:p/git/commit/:sha, .../git/diff?sha=<sha|WIP>&path=&oldPath=, .../git/branches   one commit with its files, one file's diff (capped 400 KB), branches/remotes/tags with ahead/behind and agents: all read-only
//   GET /api/p/:p/git/changes   the source control panel's file lists (staged / changes / untracked / conflicts) and the stash list: read-only
//   GET/POST /api/p/:p/git/actions   the repo state and the confirmed, non-destructive git actions (fetch, pull --ff-only, push, stash, branch, tag, stage, unstage, commit...; server/git/actions.mjs)
//   POST /api/mcp/call     the lanedeck MCP server of a Telegram bot-agent run (server/mcp/http.mjs): loopback only, no browser, a run token
//                          that fixes the project; never reachable with the dashboard's access token from another machine
//   GET /api/p/:p/git/remote   is the upstream reachable and did it move (git ls-remote, read-only)
//   GET /api/p/:p/code/{tree,files,file}, POST /api/p/:p/code/save   LD Code, the project folder in an editor (server/code/code.mjs): every route
//                          local-only (the Settings guard; no remote listing or reading, even with the token); the save also needs the CSRF
//                          token, refuses a file changed on disk and runs nothing
//   GET /api/p/:p/session/checks?sid=, POST /api/p/:p/session/open   "New session" (server/session/newsession.mjs): the checks of a main
//                          session (reports only) and the launch of the next one in the project folder; local-only, the POST with the CSRF token
//   GET/POST /api/p/:p/session/start, GET /api/p/:p/session/links   the one-click "New session" (server/session/oneclick.mjs): checks,
//                          fixes, the handoff, the next session with its first message, and the old -> new links; same guards
//   POST /api/p/:p/session/reopen, POST /api/p/:p/session/cli   open the made session in Desktop again; ask `claude auth status`
//                          again (the sign-in state is also the sticky live topic `cli.auth`, server/session/cli-auth.mjs)
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import next from "next";
import { listSkills } from "./skills.mjs";
import { createGuard, refuseHttp, refuseSocket } from "./guard.mjs";
import config, { configPath, getConfig, publicConfig, projectById, remoteAuthProblem } from "./config.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Where the runners / PR board keep their cache (<DATA_ROOT>/data/...). The npm launcher sets LANEDECK_DATA_DIR because an installed package folder may be read-only.
const DATA_ROOT = process.env.LANEDECK_DATA_DIR || ROOT;
const HOST = config.server.host;
const PORT = config.server.port;
const ALLOWED_HOSTS = config.server.allowedHosts;
const dev = process.argv.includes("--dev");
{
  // Reachable from outside with no access token: refuse to start (server/guard.mjs, config.mjs remoteAuthProblem).
  const problem = remoteAuthProblem(config.server);
  if (problem) {
    console.error(`lanedeck will not start: ${problem}\nConfig file: ${configPath()}`);
    process.exit(1);
  }
}
// The one Host / Origin / access-token guard, run before every handler (server/guard.mjs). The token is read live, so a rotation
// in Settings applies at once.
const guard = createGuard({
  port: PORT, allowedHosts: ALLOWED_HOSTS,
  auth: () => ({ token: getConfig().server.accessToken, allowUnauthenticatedRemote: getConfig().server.allowUnauthenticatedRemote }),
});
if (!dev) process.env.NODE_ENV = "production";

const inbox = await import("./inbox.mjs");
const FIRST = getConfig().projects[0].id;
inbox.startFirst();
const { createCi } = await import("./ci/http.mjs");
const ci = createCi({ root: DATA_ROOT });
// The runners summary rides the same SSE channel as the inbox (event `ci.runners`): published when the CI reader learns
// something (debounced to <= 1 per 2 s) and every 30 s (time moves the numbers); skipped when unchanged.
{
  let t = null;
  const pushCi = () => {
    t = null;
    // only what the status bar and the overview read: busy/total/queued (the 24 h bins and per-repo maps moved every few
    // seconds and resent the event for nothing; the CI page has its own WebSocket with everything)
    try { const a = ci.summary(); inbox.publish("ci.runners", { busy: a.busy, total: a.total, queued: a.queued }); } catch (e) { console.error("ci.runners", e.message); }
  };
  const schedule = () => { if (!t) t = setTimeout(pushCi, 2000); };
  ci.onChange(schedule);
  setInterval(schedule, 30000).unref?.();
  setTimeout(pushCi, 3000).unref?.();
}
const { createPrs } = await import("./prs/board.mjs");
let telegram = null; // the per-project Telegram bots (server/telegram/), created below
const prs = createPrs({ root: DATA_ROOT, firstId: FIRST, projectOf: projectById });
const { createMine } = await import("./mine/mine.mjs");
const { createArchiveApi } = await import("./archive.mjs");
const mine = createMine({ boardOf: prs.boardOf, projectOf: projectById });
const { createIssues } = await import("./issues/issues.mjs"); // /api/issues: the repo's issues (read) and opening one (the only write)
const issues = createIssues({ projectOf: projectById });
const { createProjects } = await import("./projects/projects.mjs"); // /api/p/:p/projects: GitHub Projects (v2) boards (read) and four guarded writes
const ghProjects = createProjects({ projectOf: projectById, isLocal: (req) => settings.isLocal(req), writeGuard: (req) => settings.writeGuard(req) });
// The Inbox's GitHub tab: one poller for every linked repo, awake only while a page is connected (it sleeps at 0 pages and a
// connecting page wakes it). Its rows are pushed to the pages as the sticky `notify.data` / `notify.state` events
// (server/notify/push.mjs), so tabs never poll. New unread rows also go out as a `notify` event (not sticky: an old toast is
// never replayed).
const { createNotify } = await import("./notify/notify.mjs");
const { createNotifyPush } = await import("./notify/push.mjs");
let notifyPush = null;
const notify = createNotify({
  root: DATA_ROOT,
  wanted: () => inbox.clientCount() > 0,
  onFresh: (fresh) => inbox.sendEvent("notify", { at: Date.now(), fresh }),
  onChange: () => notifyPush?.push(),
});
notifyPush = createNotifyPush({ answer: notify.publicAnswer, publishEach: inbox.publishEach });
inbox.onClient((pid) => {
  notifyPush.push(pid);
  setTimeout(() => notify.wake(), 0); // after the page is counted (server/inbox.mjs addSseClient)
});
const { usage: githubUsage, spend: budgetSpend, refund: budgetRefund } = await import("./budget.mjs");
const { createLoad } = await import("./load/load.mjs");
const { features: platformFeatures } = await import("./platform.mjs");
const { createRemote } = await import("./load/remote.mjs");
const remote = createRemote();
let machineLive = null; // the machine-wide live topics (server/live/machine.mjs), created below
const load = createLoad({ machines: remote.list, onSample: () => machineLive?.onLoad() });
const { createSettings } = await import("./settings.mjs");
const { createTelegram } = await import("./telegram/bot.mjs");
const { createTelegramHttp } = await import("./telegram/http.mjs");
// The lanedeck tools of a project (#95): the Telegram bot's fast commands and the bot agent's MCP server read the same functions.
const { createTokens } = await import("./mcp/tokens.mjs");
const { createProjectTools } = await import("./mcp/tools.mjs");
const { createMcpHttp } = await import("./mcp/http.mjs");
const mcpTokens = createTokens();
const projectTools = createProjectTools({
  projectOf: projectById,
  inboxOf: (pid) => inbox.getInbox(pid)?.last() ?? null,
  refresh: (pid) => inbox.getInbox(pid)?.refresh(),
  boardOf: (pid) => { prs.touch(pid); return prs.boardOf(pid); },
  ciJobs: (pid, limit) => ci.jobsOf(projectById(pid)?.repo, limit),
  issuesOf: (pid, f) => (projectById(pid)?.repo ? issues.list(pid, projectById(pid).repo, f, false) : Promise.resolve({ error: { code: "norepo", text: "no GitHub repository is set for this project" } })),
  sendToSession: (ctx, sid, message) => telegram.chat.sendToSession(ctx, sid, message),
});
const mcpHttp = createMcpHttp({ tokens: mcpTokens, tools: projectTools, isLocal: guard.isLocal });
const mcpHost = HOST === "::1" ? "[::1]" : "127.0.0.1";
telegram = createTelegram({
  stateFile: join(dirname(configPath()), "telegram-state.json"), getConfig, inboxOf: (pid) => inbox.getInbox(pid)?.last() ?? null,
  tools: projectTools, agent: { tokens: mcpTokens, mcpUrl: `http://${mcpHost}:${PORT}/api/mcp/call`, configDir: dirname(configPath()) },
});
inbox.onSnapshot((pid, s) => telegram.onSnapshot(pid, s));
{
  // Session context (server/context.mjs): a main session that got big tells the project's Telegram chat, once per level. The
  // machine-wide list is read while a page is open; with a paired bot it is also read once a minute when no page is.
  const { createContextAlerts } = await import("./context.mjs");
  const ctxAlerts = createContextAlerts({ send: (pid, s, level) => telegram.sendContext(pid, s, level) });
  inbox.onAllAgents((all) => { if (getConfig().context.enabled) void ctxAlerts.check(all.sessions); });
  setInterval(() => {
    if (getConfig().context.enabled && getConfig().projects.some((p) => p.telegram?.token)) inbox.allAgents().catch(() => {});
  }, 60e3).unref?.();
}
const startTelegram = () => { telegram.sync(); for (const p of getConfig().projects) if (p.telegram?.token) inbox.getInbox(p.id)?.refresh(); }; // a connected project is read even when no page shows it
startTelegram();
/** The project's git or settings said something new: rebuild the instances that copied the repo / default branch / folders (#106). */
const reconcileProjects = () => { inbox.reconcileInstances(); prs.reconcile(); };
{
  const { onDetected } = await import("./projectgit.mjs");
  onDetected(() => reconcileProjects());
  // A remote added (or origin/HEAD changed) in a project folder is noticed by a stat of three files; the instances are checked every 15 s.
  setInterval(() => { try { reconcileProjects(); } catch (e) { console.error("reconcile", e.message); } }, 15000).unref?.();
}
const settings = createSettings({ port: PORT, broadcast: inbox.sendEvent, refresh: (id) => inbox.getInbox(id)?.refresh(), reloaded: () => { reconcileProjects(); notifyPush.push(); startTelegram(); void cliAuth.refresh(); /* the claude path may have changed */ }, telegram: createTelegramHttp({ service: telegram }) });
/** The overview's per-project counters and the GitHub budget (GET /api/machine, topic `machine`): only what the overview and
 *  Settings read (the project's name and default branch come from the config the page already has). */
function machineCounters() {
  const g = githubUsage();
  return { projects: inbox.summaries().map((p) => ({ id: p.id, questions: p.questions, behind: p.behind })), github: { used: g.used, limit: g.limit, owners: g.owners } };
}
{
  const { createMachineLive } = await import("./live/machine.mjs");
  const { transcriptFile } = await import("./transcript.mjs");
  machineLive = createMachineLive({
    agents: inbox.allAgents,
    load: load.answer,
    // the overview's counters: summaries() starts every project, as the polled GET /api/machine always did
    machine: machineCounters,
    transcriptFile: (id) => transcriptFile(id, { agents: inbox.allAgents }),
    isLocal: settings.isLocal,
  });
  inbox.onSseAttach(machineLive.attach);
}
const { leanAgent } = await import("./live/machine.mjs");
const { sendJsonTagged } = await import("./etag.mjs");
const app = next({ dev, dir: ROOT, hostname: HOST, port: PORT });
const handle = app.getRequestHandler();
await app.prepare();

const { createGitApi } = await import("./git/graph.mjs");
const { createAvatars } = await import("./git/avatars.mjs");
const avatarWho = (pid) => `avatars:${pid}`;
const gitApi = createGitApi({
  projectOf: projectById,
  // the files map's last tree per repository, so a page open is answered at once, even after a restart (server/git/treestore.mjs)
  treeCacheDir: join(dirname(configPath()), "files-map-cache"),
  // commit authors -> GitHub pictures: noreply addresses need no call; others one budgeted GraphQL call, cached a day next to the config
  avatars: createAvatars({
    exec: (args) => new Promise((ok) => { try { const c = execFile(getConfig().tools.gh, args, { windowsHide: true, maxBuffer: 2 << 20, timeout: 20000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (e, out) => ok({ err: e, out: String(out) })); c.on("error", (e) => ok({ err: e, out: "" })); } catch (e) { ok({ err: e, out: "" }); } }),
    spend: (pid) => budgetSpend(1, avatarWho(pid)),
    refund: (pid) => budgetRefund(1, avatarWho(pid)),
    repoOf: (pid) => projectById(pid)?.repo ?? null,
    file: join(dirname(configPath()), "avatar-cache.json"),
  }),
  // the agents that worked on a branch (server/agentbranch.mjs, via the machine-wide agent list, cached 3 s)
  agentsOf: async (pid) => (await inbox.allAgents()).agents.filter((a) => a.project === pid && a.branch).map((a) => ({ id: a.id, title: a.name, branch: a.branch })),
});
const { createGitActions } = await import("./git/actions.mjs");
const gitActions = createGitActions({ projectOf: projectById, invalidate: (pid) => gitApi.invalidate(pid) });
const archiveApi = createArchiveApi({ inbox: (id) => inbox.getInbox(id) });
const { createCode } = await import("./code/code.mjs");
const code = createCode({ projectOf: projectById, writeGuard: settings.writeGuard, isLocal: settings.isLocal });
const { createNewSession, findClaude } = await import("./session/newsession.mjs");
// the claude CLI's sign-in state: asked at start and every few minutes, pushed to every page as the sticky `cli.auth` topic
const { createCliAuth } = await import("./session/cli-auth.mjs");
const cliAuth = createCliAuth({ claude: () => findClaude(), onChange: (v) => inbox.publish("cli.auth", v) });
cliAuth.start();
const newSession = createNewSession({ sessionsOf: async (pid) => ((await inbox.allAgents()).sessions ?? []).filter((s) => s.project === pid), isLocal: settings.isLocal, writeGuard: settings.writeGuard, cliAuth });
const json = (res, body) => {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** /api/p/<id>/<rest> -> { pid, url } with the path rewritten to /api/<rest>; anything else -> the first project. A bad id is null. */
function scoped(url) {
  const m = /^\/api\/p\/([\w-]{1,40})(\/.*)$/.exec(url.pathname);
  if (!m) return { pid: FIRST, url };
  const u = new URL(url.href);
  u.pathname = "/api" + m[2];
  return { pid: m[1], url: u };
}
const notFound = (res, what) => { res.writeHead(404, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ error: what })); };

const server = createServer(async (req, res) => {
  try {
    const url0 = new URL(req.url ?? "/", "http://localhost");
    if (guard.exchange(req, res, url0)) return;
    const api = url0.pathname.startsWith("/api/");
    const refused = guard.check(req, api);
    if (refused) return refuseHttp(res, refused, { html: !api && !url0.pathname.startsWith("/_next/") });
    if (url0.pathname === "/api/mcp/call" && (await mcpHttp.handle(req, res, url0))) return;
    const { pid, url } = scoped(url0);
    if (pid !== FIRST || url !== url0) {
      if (!projectById(pid)) return notFound(res, "unknown project");
    }
    if (url.pathname.startsWith("/api/ci/") && (await ci(req, res, url))) return;
    if (url.pathname.startsWith("/api/prs/") && (await prs.handle(req, res, url, pid))) return;
    if ((url.pathname === "/api/git/actions" || url.pathname === "/api/git/remote") && (await gitActions.handle(req, res, url, pid))) return;
    if (url.pathname.startsWith("/api/git/") && (await gitApi.handle(req, res, url, pid))) return;
    if (url.pathname.startsWith("/api/archive") && (await archiveApi.handle(req, res, url, pid))) return;
    if (url.pathname.startsWith("/api/code/") && (await code.handle(req, res, url, pid))) return;
    // only through the explicit /api/p/<id>/session/... form, never the first-project alias
    if (url0.pathname.startsWith("/api/p/") && url.pathname.startsWith("/api/session/") && (await newSession.handle(req, res, url, pid))) return;
    if (url.pathname.startsWith("/api/issues") && (await issues.handle(req, res, url, pid))) return;
    if (url0.pathname.startsWith("/api/p/") && url.pathname.startsWith("/api/projects") && (await ghProjects.handle(req, res, url, pid))) return;
    if (url.pathname === "/api/mine" && (await mine.handle(req, res, url, pid))) return;
    if (url.pathname.startsWith("/api/notify") && (await notify.handle(req, res, url, pid))) return;
    if (req.method === "GET" && url.pathname === "/api/agents") {
      const all = await inbox.allAgents();
      if (url.searchParams.get("full") === "1") return json(res, all);
      return void sendJsonTagged(req, res, { agents: [...all.agents, ...(all.sessions ?? [])].map((a) => leanAgent(a)), projects: all.projects, hidden: all.hidden, windowHours: all.windowHours });
    }
    if (req.method === "GET" && /^\/api\/agents\/[\w-]{1,80}$/.test(url.pathname) && url.pathname !== "/api/agents/hidden" && url.pathname !== "/api/agents/removed") {
      const id = url.pathname.slice("/api/agents/".length);
      const a = (await inbox.allAgents()).agents.find((x) => x.id === id);
      return a ? void sendJsonTagged(req, res, { agent: { ...inbox.wireAgent(a), project: a.project, dir: a.dir } }) : notFound(res, "unknown agent");
    }
    if (req.method === "GET" && url.pathname === "/api/live/sub") return void (await machineLive.handleSub(req, res, url));
    if (req.method === "GET" && url.pathname === "/api/skills") return void sendJsonTagged(req, res, { skills: await listSkills() });
    if (req.method === "GET" && url.pathname === "/api/machine") return void sendJsonTagged(req, res, machineCounters());
    if (url.pathname === "/api/load" && ((await remote.handle(req, res, url)) || (await load.handle(req, res, url)))) return;
    if ((url.pathname === "/api/settings" || url.pathname === "/api/settings/token" || url.pathname === "/api/settings/csrf" || url.pathname === "/api/devices" || url.pathname.startsWith("/api/devices/") || url.pathname === "/api/projects/detect" || url.pathname === "/api/agents/hidden" || url.pathname === "/api/agents/removed" || /^\/api\/agents\/[\w-]+\/(?:focus|transcript)$/.test(url.pathname) || url.pathname.startsWith("/api/telegram")) && (await settings.handle(req, res, url))) {
      if ((url.pathname === "/api/agents/hidden" || url.pathname === "/api/agents/removed") && req.method === "POST") void machineLive.poke(); // the pages see the change at once
      return;
    }
    // setup writes into a project: only through the explicit /api/p/<id>/setup form, never the first-project alias
    if ((url.pathname === "/api/setup" || url.pathname === "/api/setup/instructions" || url.pathname === "/api/setup/protocol") && url !== url0 && (await settings.handle(req, res, url, pid))) return;
    if (req.method === "GET" && url.pathname === "/api/config") return json(res, publicConfig());
    if (req.method === "GET" && url.pathname === "/api/snapshot") return void sendJsonTagged(req, res, await inbox.getInbox(pid).quickSnapshot(url.searchParams.get("files") === "1"));
    if (req.method === "GET" && url.pathname === "/api/branch") return json(res, await inbox.getInbox(pid).branchAnswer(url.searchParams.has("pull")));
    if (req.method === "GET" && url.pathname === "/api/events") return void (await inbox.getInbox(pid).addSseClient(req, res, url));
    await handle(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("error");
  }
});

// Only /api/ci/ws and /api/prs/ws are ours; any other upgrade (Next's dev HMR) is left to the handlers Next registers itself.
// Every upgrade, ours or Next's, passes the guard first; a refused one is answered and closed here.
server.prependListener("upgrade", (req, socket) => {
  const refused = guard.check(req);
  if (refused) refuseSocket(socket, refused);
});
server.on("upgrade", (req, socket, head) => {
  if (socket.destroyed) return;
  let url;
  try { url = new URL(req.url ?? "/", "http://localhost"); } catch { return; }
  const sc = scoped(url);
  if (sc.url.pathname === "/api/prs/ws") {
    try { prs.upgrade(req, socket, head, sc.pid); } catch (error) { console.error(error); socket.destroy(); }
    return;
  }
  if (url.pathname !== "/api/ci/ws") return;
  try { ci.upgrade(req, socket, head, url); } catch (error) { console.error(error); socket.destroy(); }
});

server.listen(PORT, HOST, () => {
  console.log(
    `${config.ui.title} (${dev ? "dev" : "production"}): http://localhost:${PORT}  (${getConfig().projects.length} project(s); first: ${FIRST}, watching ${inbox.getInbox(FIRST).INBOX} and the agents under ${inbox.getInbox(FIRST).PROJECT})`,
  );
  const f = platformFeatures();
  if (f.platform !== "win32") console.log(`Platform: ${f.platformName}. ${f.note} The CI panel for this machine needs the native docker CLI; see README "Platform support".`);
});
