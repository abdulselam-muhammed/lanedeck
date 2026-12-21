// The author pictures of the Git graph (server/git/avatars.mjs): noreply parsing, the GitHub lookup with a faked gh, caching, fallbacks.
//   node --test tests/git-avatars.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseNoreply, isBot, avatarUrl, cleanUrl, fromAddress, buildQuery, createAvatars, DAY_MS } from "../server/git/avatars.mjs";

const S1 = "a".repeat(40), S2 = "b".repeat(40), S3 = "c".repeat(40);

test("noreply addresses: with id, without id, bots, and everything else", () => {
  assert.deepEqual(parseNoreply("12345+alice@users.noreply.github.com"), { id: "12345", login: "alice" });
  assert.deepEqual(parseNoreply("Alice@users.noreply.github.com"), { id: null, login: "Alice" });
  assert.deepEqual(parseNoreply("363042719+lanedeck-agents[bot]@users.noreply.github.com"), { id: "363042719", login: "lanedeck-agents[bot]" });
  assert.equal(parseNoreply("alice@example.com"), null);
  assert.equal(parseNoreply("alice@users.noreply.github.com.evil.io"), null);
  assert.equal(parseNoreply("a b@users.noreply.github.com"), null);
  assert.equal(parseNoreply(""), null);
  assert.equal(parseNoreply(undefined), null);
});

test("urls: by id, by login, and only the GitHub avatar host is ever accepted", () => {
  assert.equal(avatarUrl("7", "x"), "https://avatars.githubusercontent.com/u/7?s=64");
  assert.equal(avatarUrl(null, "bob"), "https://avatars.githubusercontent.com/bob?s=64");
  assert.equal(avatarUrl(null, null), null);
  assert.equal(cleanUrl("https://avatars.githubusercontent.com/u/9?v=4&s=400"), "https://avatars.githubusercontent.com/u/9?s=64");
  assert.equal(cleanUrl("http://avatars.githubusercontent.com/u/9"), null);
  assert.equal(cleanUrl("https://www.gravatar.com/avatar/abc"), null);
  assert.equal(cleanUrl("javascript:alert(1)"), null);
  assert.equal(cleanUrl(null), null);
});

test("bots are recognised by name or address; an address alone resolves without a call", () => {
  assert.ok(isBot("dependabot[bot]", "x@example.com"));
  assert.ok(isBot("x", "1+y[bot]@users.noreply.github.com"));
  assert.ok(!isBot("alice", "alice@example.com"));
  assert.equal(fromAddress("alice", "alice@example.com"), null);
  const b = fromAddress("lanedeck-agents[bot]", "363042719+lanedeck-agents[bot]@users.noreply.github.com");
  assert.equal(b.bot, true);
  assert.equal(b.url, "https://avatars.githubusercontent.com/u/363042719?s=64");
});

test("the query inlines only full hex shas", () => {
  const q = buildQuery([S1, 'x"){evil', S2]);
  assert.ok(q.includes(`c0:object(oid:"${S1}")`) && q.includes(`c1:object(oid:"${S2}")`));
  assert.ok(!q.includes("evil"));
});

const answer = (map) => ({ err: null, out: JSON.stringify({ data: { repository: map } }) });

test("noreply authors never call gh; unknown addresses without a repo stay initials", async () => {
  let calls = 0;
  const svc = createAvatars({ exec: async () => (calls++, answer({})), repoOf: () => null });
  const r = await svc.resolve("p", [
    { sha: S1, email: "9+bob@users.noreply.github.com", name: "Bob" },
    { sha: S2, email: "alice@example.com", name: "Alice" },
  ]);
  assert.equal(calls, 0);
  assert.equal(r["9+bob@users.noreply.github.com"].url, "https://avatars.githubusercontent.com/u/9?s=64");
  assert.deepEqual(r["alice@example.com"], { url: null, login: null, name: "Alice", bot: false });
});

test("lookup through gh: one call for all addresses, cached for a day, never the email in the call", async () => {
  let t = 1000, calls = [];
  const exec = async (args) => {
    calls.push(args);
    return answer({ c0: { author: { user: { login: "alice-gh", avatarUrl: "https://avatars.githubusercontent.com/u/55?v=4" } } }, c1: { author: { user: null } } });
  };
  const svc = createAvatars({ exec, repoOf: () => "owner/name", now: () => t });
  const who = [{ sha: S1, email: "Alice@Example.com", name: "Alice" }, { sha: S2, email: "ghost@example.com", name: "Ghost" }];
  const r = await svc.resolve("p", who);
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(calls).includes("example.com"), "no address is sent");
  assert.equal(r["alice@example.com"].url, "https://avatars.githubusercontent.com/u/55?s=64");
  assert.equal(r["alice@example.com"].login, "alice-gh");
  assert.equal(r["ghost@example.com"].url, null);
  await svc.resolve("p", who); // cached, the "no account" answer too
  assert.equal(calls.length, 1);
  t += DAY_MS + 1;
  await svc.resolve("p", who);
  assert.equal(calls.length, 2);
});

test("no budget, a failing gh, a missing commit: silent fallback and nothing cached wrongly", async () => {
  let spendOk = false, execOk = false, n = 0;
  const refunds = [];
  const svc = createAvatars({
    exec: async () => (n++, execOk ? answer({ c0: null }) : { err: new Error("gh: not logged in"), out: "" }),
    spend: () => spendOk,
    refund: () => refunds.push(1),
    repoOf: () => "owner/name",
  });
  const who = [{ sha: S3, email: "c@example.com", name: "C" }];
  assert.equal((await svc.resolve("p", who))["c@example.com"].url, null);
  assert.equal(n, 0); // budget used up: no call
  spendOk = true;
  assert.equal((await svc.resolve("p", who))["c@example.com"].url, null);
  assert.equal(n, 1);
  assert.equal(refunds.length, 1); // a failed call gives its budget unit back
  execOk = true; // commit not on GitHub yet (null object): not cached, asked again
  await svc.resolve("p", who);
  await svc.resolve("p", who);
  assert.equal(n, 3);
});

test("a bot answered by GitHub is a bot; the cache file lives where it is told and survives a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ld-av-"));
  const file = path.join(dir, "avatar-cache.json");
  let n = 0;
  const exec = async () => (n++, answer({ c0: { author: { user: { login: "some-app[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/1?v=4" } } } }));
  const mk = () => createAvatars({ exec, repoOf: () => "owner/name", file });
  const who = [{ sha: S1, email: "app@example.com", name: "some-app" }];
  const r = await mk().resolve("p", who);
  assert.equal(r["app@example.com"].bot, true);
  await new Promise((ok) => setTimeout(ok, 700)); // the debounced write
  assert.ok(fs.existsSync(file));
  const r2 = await mk().resolve("p", who);
  assert.equal(n, 1);
  assert.equal(r2["app@example.com"].login, "some-app[bot]");
  fs.rmSync(dir, { recursive: true, force: true });
});
