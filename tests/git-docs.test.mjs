// The files map's docs layer (server/git/docs.mjs + readDocFile / withDocs in server/git/tree.mjs): link extraction and resolution, titles,
// folder docs, and the reader route's refusals on a real throw-away repo.
//   node --test tests/git-docs.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { docLinks, docTitle, extractLinks, folderDocs, linkIndex, normalize, readDocs, resolveLink } from "../server/git/docs.mjs";
import { createReader } from "../server/git/graph.mjs";

const FILES = ["README.md", "docs/guide.md", "docs/setup.md", "docs/api/index.md", "src/app.ts", "src/util/math.ts", "notes/Ideas.md", "notes/CLAUDE.md", "other/Ideas.md"];
const idx = linkIndex(FILES);
const md = (from, target) => resolveLink(from, { kind: "md", target }, idx);

test("extractLinks: markdown links, images, wikilinks and backtick paths; fenced code is skipped", () => {
  const text = [
    "See [the guide](docs/guide.md) and ![logo](img/logo.png 'x').",
    "Also [[setup]] and [[docs/api/index|the API]] and [[guide#Install]].",
    "The entry is `src/app.ts`, run `npm run build` or `ls` here.",
    "```",
    "[not](a-link.md) `src/util/math.ts`",
    "```",
    "[spaced](<docs/setup.md>)",
  ].join("\n");
  assert.deepEqual(extractLinks(text), [
    { kind: "md", target: "docs/guide.md" },
    { kind: "md", target: "img/logo.png" },
    { kind: "wiki", target: "setup" },
    { kind: "wiki", target: "docs/api/index" },
    { kind: "wiki", target: "guide#Install" },
    { kind: "code", target: "src/app.ts" },
    { kind: "md", target: "docs/setup.md" },
  ]);
});

test("normalize: dots and parents, never above the root", () => {
  assert.equal(normalize("a/./b/../c"), "a/c");
  assert.equal(normalize("../x"), null);
  assert.equal(normalize("a/.."), null);
});

test("resolveLink: relative, ../, a leading slash, anchors and queries stripped, folders, missing and external ignored", () => {
  assert.equal(md("README.md", "docs/guide.md"), "docs/guide.md");
  assert.equal(md("docs/guide.md", "setup.md#install"), "docs/setup.md");
  assert.equal(md("docs/guide.md", "./api/index.md?plain=1"), "docs/api/index.md");
  assert.equal(md("docs/api/index.md", "../../src/app.ts"), "src/app.ts");
  assert.equal(md("docs/api/index.md", "/src/util/math.ts"), "src/util/math.ts");
  assert.equal(md("docs/guide.md", "../src/util"), "src/util", "a link to a folder points at the folder");
  assert.equal(md("docs/guide.md", "../src/util/"), "src/util");
  assert.equal(md("docs/guide.md", "missing.md"), null);
  assert.equal(md("docs/guide.md", "../../../etc/passwd"), null);
  assert.equal(md("docs/guide.md", "https://example.com/docs/setup.md"), null);
  assert.equal(md("docs/guide.md", "mailto:a@example.com"), null);
  assert.equal(md("docs/guide.md", "#install"), null);
  assert.equal(md("docs/guide.md", "guide.md"), null, "a link to itself does not count");
  assert.equal(md("docs/guide.md", "set%75p.md"), "docs/setup.md", "url-encoded names");
});

test("resolveLink: wikilinks by path, by unique name, never ambiguous; backticks relative to the file, else the root", () => {
  const w = (from, target) => resolveLink(from, { kind: "wiki", target }, idx);
  const c = (from, target) => resolveLink(from, { kind: "code", target }, idx);
  assert.equal(w("docs/guide.md", "setup"), "docs/setup.md");
  assert.equal(w("README.md", "setup"), "docs/setup.md", "by name anywhere in the repo");
  assert.equal(w("README.md", "docs/api/index"), "docs/api/index.md");
  assert.equal(w("README.md", "Ideas"), null, "two docs share the name");
  assert.equal(w("notes/CLAUDE.md", "Ideas"), "notes/Ideas.md", "the one next to the file wins");
  assert.equal(w("README.md", "nothing"), null);
  assert.equal(c("README.md", "src/app.ts"), "src/app.ts");
  assert.equal(c("docs/guide.md", "src/app.ts"), "src/app.ts", "falls back to the repo root");
  assert.equal(c("docs/guide.md", "api/index.md"), "docs/api/index.md");
  assert.equal(c("README.md", "src/nope.ts"), null);
});

test("docLinks: unique edges, titles from the first heading", () => {
  const texts = new Map([
    ["README.md", "# Demo app\n\nSee [guide](docs/guide.md), [[setup]], [guide again](./docs/guide.md#x) and [gone](gone.md)."],
    ["docs/guide.md", "Intro line without heading, links back to [home](../README.md)."],
  ]);
  const { links, titles } = docLinks(FILES, texts);
  assert.deepEqual(links, [
    { from: "README.md", to: "docs/guide.md" },
    { from: "README.md", to: "docs/setup.md" },
    { from: "docs/guide.md", to: "README.md" },
  ]);
  assert.equal(titles.get("README.md"), "Demo app");
  assert.equal(titles.get("docs/guide.md"), "Intro line without heading, links back to home.");
});

test("docTitle: first heading cleaned, code fences skipped, RTL text kept, else the first prose line", () => {
  assert.equal(docTitle("```\n# not a title\n```\n## The **real** `title` ##\n"), "The real title");
  assert.equal(docTitle("# [Linked](x.md) heading"), "Linked heading");
  assert.equal(docTitle("# دليل الإعداد\n\nنص"), "دليل الإعداد");
  assert.equal(docTitle("\uFEFFJust prose here.\n"), "Just prose here.");
  assert.equal(docTitle(""), "");
  assert.ok(docTitle("# " + "x".repeat(400)).length <= 140);
});

test("folderDocs: README first, then CLAUDE.md, then AGENTS.md", () => {
  const d = folderDocs(["README.md", "a/AGENTS.md", "a/CLAUDE.md", "b/AGENTS.md", "c/readme.md", "c/CLAUDE.md", "d/x.md"]);
  assert.equal(d.get("."), "README.md");
  assert.equal(d.get("a"), "a/CLAUDE.md");
  assert.equal(d.get("b"), "b/AGENTS.md");
  assert.equal(d.get("c"), "c/readme.md");
  assert.equal(d.has("d"), false);
});

// ---------- a real repo ----------

const has = spawnSync("git", ["--version"]).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ld-docs-"));
const repo = path.join(tmp, "demo-app");
const g = (...a) => {
  const r = spawnSync("git", ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(a.join(" ") + ": " + r.stderr);
};
const write = (f, data) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), data); };

before(() => {
  if (!has) return;
  fs.mkdirSync(repo, { recursive: true });
  g("init", "-q", "-b", "main");
  write("README.md", "# Demo\n\nStart with [the API](api/README.md) and `lib/a.js`.\n");
  write("api/README.md", "# API notes\n\nBack to [[README]].\n");
  write("lib/CLAUDE.md", "# Lib rules\n");
  write("lib/a.js", "1\n");
  write("big.md", "# Big\n" + "x".repeat(600 * 1024));
  write("bin.md", Buffer.from([35, 32, 65, 0, 66]));
  g("add", "."); g("commit", "-q", "-m", "docs");
  write("untracked.md", "# not tracked\n");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("reader.tree: titles, folder docs and cross links", { skip: !has }, async () => {
  const r = createReader(repo);
  const first = await r.tree();
  assert.equal(first.docsPending, true, "the first answer does not wait for the docs");
  assert.deepEqual(first.links, []);
  const layer = await r.tree({ docs: true });
  assert.equal(layer.titles["api/README.md"], "API notes");
  assert.equal(layer.docs.lib, "lib/CLAUDE.md");
  const t = await r.tree();
  assert.equal(t.docsPending, false);
  const find = (id) => t.nodes.find((n) => n.id === id);
  assert.equal(find("README.md").title, "Demo");
  assert.equal(find("api").doc, "api/README.md");
  assert.equal(find("api").title, "API notes");
  assert.equal(find("lib").doc, "lib/CLAUDE.md");
  assert.equal(find(".").doc, "README.md");
  assert.deepEqual(t.links, [
    { from: "README.md", to: "api/README.md" },
    { from: "README.md", to: "lib/a.js" },
    { from: "api/README.md", to: "README.md" },
  ]);
});

test("readDocs: the byte budget stops reading, a binary doc is skipped", { skip: !has }, () => {
  const files = ["README.md", "api/README.md", "bin.md", "big.md"];
  const all = readDocs(fs.realpathSync(repo), files);
  assert.equal(all.titles.has("bin.md"), false);
  assert.equal(all.titles.get("big.md"), "Big");
  const tiny = readDocs(fs.realpathSync(repo), files, { total: 40 });
  assert.equal(tiny.titles.has("README.md"), true, "shallow docs are read first");
  assert.equal(tiny.titles.has("api/README.md"), false, "the budget ran out");
});

test("reader.docFile: tracked .md only, capped at 512 KB, never outside the repo, never binary", { skip: !has }, async () => {
  const r = createReader(repo);
  const d = await r.docFile("api/README.md");
  assert.deepEqual(d, { path: "api/README.md", text: "# API notes\n\nBack to [[README]].\n", truncated: false });
  const big = await r.docFile("big.md");
  assert.equal(big.truncated, true);
  assert.equal(Buffer.byteLength(big.text), 512 * 1024);
  await assert.rejects(() => r.docFile("lib/a.js"), { code: "bad-path" }, "not a doc");
  await assert.rejects(() => r.docFile("untracked.md"), { code: "not-found" }, "not tracked");
  await assert.rejects(() => r.docFile("missing.md"), { code: "not-found" });
  await assert.rejects(() => r.docFile("../outside.md"), { code: "bad-path" });
  await assert.rejects(() => r.docFile("/etc/x.md"), { code: "bad-path" });
  await assert.rejects(() => r.docFile("C:/x.md"), { code: "bad-path" });
  await assert.rejects(() => r.docFile("api\\README.md"), { code: "bad-path" });
  await assert.rejects(() => r.docFile("bin.md"), { code: "bad-path" }, "binary");
  await assert.rejects(() => r.docFile(""), { code: "bad-path" });
});
