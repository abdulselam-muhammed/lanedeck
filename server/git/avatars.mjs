// Who made a commit, as a picture: the avatar of each author on the Git graph. READ-ONLY, private by construction:
//   1. A GitHub noreply address (`<id>+<login>@users.noreply.github.com` or `<login>@users.noreply.github.com`) names the account itself:
//      the avatar url is built from it with NO call at all.
//   2. Other addresses are looked up ONLY on GitHub, ONLY when the project has `repo` ("owner/name") and a gh login: ONE GraphQL call
//      asks for the author account of one commit per unknown address (the commit is already on GitHub, the address is never sent anywhere:
//      GitHub answers from the commit). The call is counted against the shared budget (server/budget.mjs); no budget / no gh / any
//      failure -> the address stays unresolved (the UI draws initials). Never Gravatar or any other service.
//   3. Answers are kept per address for a day in memory and in a file next to the config (never in the project folder).
//   GET /api/p/:p/git/avatars?shas=<sha,sha,...>   { avatars: { "<email>": { url|null, login|null, name, bot } } }
//   The addresses come from the repository (git log of those shas), never from the request.
import fs from "node:fs";

export const DAY_MS = 24 * 3600e3;
const NOREPLY = /^(?:(\d{1,12})\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})?(?:\[bot\])?)@users\.noreply\.github\.com$/i;
const MAX_LOOKUP = 30; // addresses per GraphQL call
export const AVATAR_HOST = "https://avatars.githubusercontent.com/";

/** The account behind a GitHub noreply address: { id|null, login } or null for any other address. */
export function parseNoreply(email) {
  const m = NOREPLY.exec(String(email ?? "").trim());
  return m ? { id: m[1] ?? null, login: m[2] } : null;
}

/** Is this author a bot (a GitHub App such as "x[bot]", or an address that says so)? */
export const isBot = (name, email) => /\[bot\]/i.test(String(name ?? "")) || /\[bot\]/i.test(String(email ?? ""));

/** The avatar picture url of a GitHub account (64 px: the graph draws at most 22 css px, 2x screens included). */
export function avatarUrl(id, login) {
  if (id) return `${AVATAR_HOST}u/${id}?s=64`;
  return login ? `${AVATAR_HOST}${encodeURIComponent(login)}?s=64` : null;
}

/** Only an https GitHub avatar host is ever handed to the page; the size is forced to 64. */
export function cleanUrl(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol !== "https:" || x.hostname !== "avatars.githubusercontent.com") return null;
    x.search = "";
    x.searchParams.set("s", "64");
    return x.toString();
  } catch { return null; }
}

/** What the address alone tells (no call): the entry, or null when it needs a lookup. */
export function fromAddress(name, email) {
  const bot = isBot(name, email);
  const n = parseNoreply(email);
  if (n) return { url: avatarUrl(n.id, n.login), login: n.login, name: name || n.login, bot };
  return null;
}

const SHA = /^[0-9a-f]{4,40}$/i;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The GraphQL document asking for the author account of each commit, aliased c0..cN. Only validated hex shas are inlined. */
export function buildQuery(shas) {
  const parts = shas.filter((s) => /^[0-9a-f]{40}$/i.test(s)).map((s, i) => `c${i}:object(oid:"${s}"){...on Commit{author{user{login avatarUrl(size:64)}}}}`);
  return `query($o:String!,$n:String!){repository(owner:$o,name:$n){${parts.join(" ")}}}`;
}

/**
 * The avatar service.
 * @param {object} o
 * @param {(args:string[]) => Promise<{err:any,out:string}>} [o.exec]  runs `gh` (never rejects); absent -> no lookups
 * @param {(pid:string) => boolean} [o.spend]   one budget unit for a lookup; false = used up
 * @param {(pid:string) => void} [o.refund]
 * @param {(pid:string) => string|null} [o.repoOf]  the project's "owner/name" or null
 * @param {string|null} [o.file]  the cache file (next to the config); null = memory only
 * @param {() => number} [o.now]
 */
export function createAvatars({ exec, spend = () => true, refund = () => {}, repoOf = () => null, file = null, now = Date.now } = {}) {
  /** @type {Map<string, {url:string|null, login:string|null, name:string, bot:boolean, at:number}>} */
  const mem = new Map();
  let loaded = false, saveTimer = null;
  const load = () => {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [k, v] of Object.entries(j?.emails ?? {})) if (v && typeof v.at === "number") mem.set(k, { url: cleanUrl(v.url), login: typeof v.login === "string" ? v.login : null, name: String(v.name ?? ""), bot: !!v.bot, at: v.at });
    } catch { /* no file yet, or a damaged one: start empty */ }
  };
  const save = () => {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        const cut = now() - DAY_MS;
        const emails = {};
        for (const [k, v] of mem) if (v.at >= cut) emails[k] = v;
        fs.writeFileSync(file, JSON.stringify({ emails }), { mode: 0o600 });
      } catch { /* a cache that cannot be written is just not kept */ }
    }, 500);
    saveTimer.unref?.();
  };
  const fresh = (e) => e && now() - e.at < DAY_MS;
  const out = (e, name, bot) => ({ url: e.url, login: e.login, name: name || e.name, bot: e.bot || bot });

  /**
   * @param {string} pid
   * @param {{ sha: string, email: string, name: string }[]} authors  one commit per author is enough; more are ignored
   * @returns {Promise<Record<string, {url:string|null, login:string|null, name:string, bot:boolean}>>}
   */
  async function resolve(pid, authors) {
    load();
    const res = {};
    const need = []; // [{ key, sha, name }] addresses that need a GitHub lookup
    const seen = new Set();
    for (const a of authors) {
      const email = String(a.email ?? "").trim();
      const key = email.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const name = String(a.name ?? "");
      const bot = isBot(name, email);
      const direct = fromAddress(name, email);
      if (direct) { res[key] = direct; continue; }
      const hit = mem.get(key);
      if (fresh(hit)) { res[key] = out(hit, name, bot); continue; }
      res[key] = { url: null, login: null, name, bot };
      if (SHA.test(a.sha ?? "") && String(a.sha).length === 40) need.push({ key, sha: String(a.sha), name, bot });
    }
    const repo = repoOf(pid);
    if (need.length && exec && repo && REPO.test(repo)) {
      const [owner, nm] = repo.split("/");
      for (let i = 0; i < need.length; i += MAX_LOOKUP) {
        const batch = need.slice(i, i + MAX_LOOKUP);
        if (!spend(pid)) break;
        let r;
        try { r = await exec(["api", "graphql", "-f", `query=${buildQuery(batch.map((b) => b.sha))}`, "-f", `o=${owner}`, "-f", `n=${nm}`]); } catch { r = { err: true, out: "" }; }
        let repoData = null;
        if (!r.err) { try { repoData = JSON.parse(r.out)?.data?.repository ?? null; } catch { /* unreadable */ } }
        if (!repoData) { refund(pid); continue; } // failed: nothing cached, the next load tries again
        batch.forEach((b, j) => {
          const node = repoData[`c${j}`];
          if (node === undefined || node === null) return; // that commit is not on GitHub (yet): ask again later
          const user = node.author?.user;
          const entry = { url: cleanUrl(user?.avatarUrl), login: typeof user?.login === "string" ? user.login : null, name: b.name, bot: b.bot || /\[bot\]/i.test(user?.login ?? ""), at: now() };
          mem.set(b.key, entry);
          res[b.key] = out(entry, b.name, b.bot);
        });
        save();
      }
    }
    return res;
  }
  return { resolve, size: () => mem.size };
}
