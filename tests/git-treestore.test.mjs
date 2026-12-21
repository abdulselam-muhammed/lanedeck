// The files map's warm tree (server/git/treestore.mjs) and its incremental pieces: `ls-files -s` parsing, the docs scan that skips unchanged
// docs, the README blurb cache, and the store: answered from memory or the cache file at once, rebuilt in the background, docs never on the
// path of the first answer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseLsStage, readmeReader, buildTree } from "../server/git/tree.mjs";
import { fileKey, scanDocs } from "../server/git/docs.mjs";
import { cacheFileOf, createTreeStore, CACHE_VERSION } from "../server/git/treestore.mjs";

const SHA = (c) => c.repeat(40);
let tmp, root;
const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-store-"));
  fs.mkdirSync(path.join(tmp, "demo-app"));
  root = fs.realpathSync(path.join(tmp, "demo-app"));
  write("README.md", "# Demo\n\nSee [lib](lib/README.md) and `lib/a.js`.\n");
  write("lib/README.md", "# lib\n\nShared helpers.\n");
  write("lib/a.js", "1\n");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("parseLsStage: paths with their blob, conflicted stages once, junk skipped", () => {
  const rec = (mode, sha, stage, p) => `${mode} ${sha} ${stage}\t${p}`;
  const out = parseLsStage([rec("100644", SHA("a"), 0, "b.md"), rec("100644", SHA("b"), 1, "c.js"), rec("100644", SHA("c"), 2, "c.js"), "garbage", rec("100644", "xyz", 0, "bad"), rec("100644", SHA("d"), 0, "a/x y.ts"), ""].join("\0"));
  assert.deepEqual(out.files, ["a/x y.ts", "b.md", "c.js"]);
  assert.equal(out.sha.get("b.md"), SHA("a"));
  assert.equal(out.sha.get("c.js"), SHA("b"));
});

test("scanDocs: an unchanged doc is not read again, a changed one is", async () => {
  const files = ["README.md", "lib/README.md", "lib/a.js"];
  const shaOf = new Map([["README.md", SHA("1")], ["lib/README.md", SHA("2")]]);
  const one = await scanDocs(root, files, { shaOf });
  assert.equal(one.reads, 2);
  assert.equal(one.entries.get("README.md").title, "Demo");
  assert.deepEqual(one.entries.get("README.md").targets.map((t) => t.target), ["lib/README.md", "lib/a.js"]);
  const two = await scanDocs(root, files, { shaOf, prev: one.entries });
  assert.equal(two.reads, 0, "same blob, size and mtime: reused");
  assert.equal(two.entries.get("README.md"), one.entries.get("README.md"));
  const three = await scanDocs(root, files, { shaOf: new Map([...shaOf, ["lib/README.md", SHA("3")]]), prev: one.entries });
  assert.equal(three.reads, 1, "a new blob is read again");
  const budget = await scanDocs(root, files, { shaOf, prev: one.entries, total: 10 });
  assert.equal(budget.entries.size, 1, "reused docs count against the budget too");
  assert.equal(fileKey(root, "missing.md"), null);
});

test("readmeReader: the blurb cache is used while the key holds", () => {
  const files = ["README.md", "lib/README.md", "lib/a.js"];
  const cache = new Map();
  const shaOf = new Map([["lib/README.md", SHA("2")]]);
  assert.equal(readmeReader(root, files, { cache, shaOf })("lib"), "Shared helpers.");
  const key = cache.get("lib/README.md").key;
  cache.set("lib/README.md", { key, blurb: "from the cache" });
  assert.equal(readmeReader(root, files, { cache, shaOf })("lib"), "from the cache");
  assert.equal(readmeReader(root, files, { cache, shaOf: new Map([["lib/README.md", SHA("9")]]) })("lib"), "Shared helpers.", "a new blob is read");
});

/** A store over the temp folder with a fake build (no git): counts builds, a build can be held open. */
function fakeStore(extra = {}) {
  const files = ["README.md", "lib/README.md", "lib/a.js"];
  const sha = new Map(files.map((f, i) => [f, SHA(String(i + 1))]));
  const st = { builds: 0, hold: null };
  const build = async () => {
    st.builds++;
    if (st.hold) await st.hold;
    return { tree: buildTree(files, [], { now: 0 }), files, sha };
  };
  return { st, store: createTreeStore(root, { build, fail: (c) => new Error(c), ...extra }) };
}

test("store: the first answer is built and does not wait for the docs; the docs come in a second ask", async () => {
  const { st, store } = fakeStore();
  const a = await store.get("s1");
  assert.equal(st.builds, 1);
  assert.equal(a.docsPending, true);
  assert.equal(a.stale, false);
  assert.deepEqual(a.links, []);
  const d = await store.docs("s1");
  assert.deepEqual(d.links, [{ from: "README.md", to: "lib/README.md" }, { from: "README.md", to: "lib/a.js" }]);
  assert.equal(d.titles["lib/README.md"], "lib");
  assert.equal(d.docs.lib, "lib/README.md");
  assert.equal(d.version, a.version);
  const b = await store.get("s1");
  assert.equal(st.builds, 1, "same signature: no build");
  assert.equal(b.docsPending, false);
  assert.equal(b.nodes.find((n) => n.id === "lib").doc, "lib/README.md");
});

test("store: a moved repo gets the old tree at once (stale) and the new one after the background build", async () => {
  const { st, store } = fakeStore();
  await store.get("s1");
  await store.settle();
  let release;
  st.hold = new Promise((ok) => (release = ok));
  const old = await store.get("s2");
  assert.equal(old.stale, true, "answered before the build is done");
  assert.equal(old.docsPending, false, "the previous docs layer is still there");
  assert.equal(st.builds, 2);
  await store.get("s2");
  assert.equal(st.builds, 2, "one build at a time");
  release();
  await store.settle();
  const fresh = await store.get("s2");
  assert.equal(fresh.stale, false);
  assert.notEqual(fresh.version, old.version);
  store.invalidate();
  assert.equal((await store.get("s2")).stale, true, "after a git action the next ask rebuilds");
  await store.settle();
});

test("store: an old tree with the same signature is sent as is and refreshed behind", async () => {
  let t = 1000;
  const { st, store } = fakeStore({ now: () => t, ttl: 50 });
  await store.get("s1");
  t += 100;
  const a = await store.get("s1");
  assert.equal(a.stale, false);
  assert.equal(st.builds, 2, "revalidated in the background");
  await store.settle();
});

test("store: the cache file answers a new run at once, with its docs; a damaged or foreign file is ignored", async () => {
  const dir = path.join(tmp, "cache");
  const file = cacheFileOf(dir, root);
  assert.match(path.basename(file), /^tree-[0-9a-f]{16}\.json$/);
  const one = fakeStore({ file });
  await one.store.get("s1");
  await one.store.settle();
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(j.v, CACHE_VERSION);
  assert.equal(j.sig, "s1");
  assert.ok(j.docCache.length >= 2, "the analysed docs are kept for the next scan");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const two = fakeStore({ file });
  const a = await two.store.get("s1");
  assert.equal(two.st.builds, 0, "no build: straight from the file");
  assert.equal(a.stale, false);
  assert.equal(a.docsPending, false);
  assert.equal(a.nodes.find((n) => n.id === "README.md").title, "Demo");
  assert.equal((await two.store.docs("s1")).links.length, 2);

  const three = fakeStore({ file });
  const b = await three.store.get("s2");
  assert.equal(b.stale, true, "the repo moved since: the file is sent while it rebuilds");
  assert.equal(three.st.builds, 1);
  await three.store.settle();

  fs.writeFileSync(file, "{ not json");
  const four = fakeStore({ file });
  await four.store.get("s1");
  assert.equal(four.st.builds, 1, "a damaged file is rebuilt");
  await four.store.settle();
  const k = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...k, root: "/elsewhere" }));
  const five = fakeStore({ file });
  await five.store.get("s1");
  assert.equal(five.st.builds, 1, "a file of another folder is not used");
  await five.store.settle();
});
