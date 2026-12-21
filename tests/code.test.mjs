// LD Code's server (server/code/code.mjs, server/code/logic.mjs) against a throw-away repository: the folder listing with git
// markers and .gitignore, the file read with its refusals (binary, other encodings, too big, links, .git, paths that leave the
// folder), and the guarded save (no new files, the sha check / conflict, line endings and BOM kept, the write guard).
//   node --test tests/code.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createCode } from "../server/code/code.mjs";
import { createGuard } from "../server/guard.mjs";
import { decodeText, eolOf, markersOf, parseStatus, relParts, sha256, toDisk, MAX_ENTRIES, MAX_FILE } from "../server/code/logic.mjs";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ld-code-")));
const repo = path.join(tmp, "demo-app");
const outside = path.join(tmp, "outside");
const has = spawnSync("git", ["--version"]).status === 0;
const skip = { skip: !has && "git is not installed" };
const ID = ["-c", "user.name=alice", "-c", "user.email=alice@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"];
const g = (...a) => {
  const r = spawnSync("git", [...ID, ...a], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const W = (rel, data) => { const p = path.join(repo, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
const R = (rel) => fs.readFileSync(path.join(repo, ...rel.split("/")));

const guardOk = (req) => (req.headers["x-csrf-token"] === "good" ? null : [403, "missing or wrong CSRF token"]);
const code = createCode({ projectOf: (pid) => (pid === "demo" ? { id: "demo", repoPath: repo } : pid === "nofolder" ? { id: "nofolder", repoPath: null } : null), writeGuard: guardOk, isLocal: () => true });
const err = async (p) => { try { await p; } catch (e) { return { code: e.code ?? (e.unsafe ? "unsafe" : e.message), status: e.status, extra: e.extra }; } assert.fail("expected a refusal"); };
let junction = false;

before(() => {
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  if (!has) return;
  g("init", "-q");
  W(".gitignore", "ignored/\n*.log\n");
  W("a.txt", "one\ntwo\n");
  W("crlf.txt", "one\r\ntwo\r\n");
  W("bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom\n")]));
  W("src/lib/x.ts", "export const x = 1;\n");
  W("src/main.ts", "import { x } from './lib/x';\n");
  W("gone.txt", "bye\n");
  W("bin.dat", Buffer.from([1, 2, 0, 3, 4]));
  W("utf16.txt", Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]));
  W("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  g("add", "-A");
  g("commit", "-q", "-m", "first");
  W("a.txt", "one\ntwo\nthree\n"); // modified
  W("src/lib/x.ts", "export const x = 2;\n"); // modified below src/
  fs.unlinkSync(path.join(repo, "gone.txt")); // deleted
  W("new.txt", "new\n"); // untracked
  W("debug.log", "log\n"); // ignored
  W("ignored/cache.txt", "cache\n"); // ignored folder
  W("big.txt", Buffer.alloc(MAX_FILE + 10, 0x61));
  try { fs.symlinkSync(outside, path.join(repo, "out"), "junction"); junction = true; } catch { /* no links here */ }
});
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test("relParts refuses what could leave the folder or reach .git", () => {
  assert.deepEqual(relParts(""), []);
  assert.deepEqual(relParts("src/a.ts"), ["src", "a.ts"]);
  for (const p of ["../x", "/abs", "a\\b", "C:/x", "a:b", "a.txt:stream", "x/./y", "x//y", "x/", "dot.", "space ", "a\0b", 5, null, "x".repeat(2000)]) assert.throws(() => relParts(p), (e) => e.code === "bad-path", String(p));
  for (const p of [".git/config", ".GIT/config", "sub/.git/HEAD", ".Git"]) assert.throws(() => relParts(p), (e) => e.code === "git-dir" && e.status === 403, p);
});

test("decodeText, eolOf, toDisk", () => {
  assert.deepEqual(decodeText(Buffer.from("hi\n")), { ok: true, text: "hi\n", bom: false });
  assert.deepEqual(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x68])), { ok: true, text: "h", bom: true });
  assert.equal(decodeText(Buffer.from([0x61, 0, 0x62])).code, "binary");
  assert.equal(decodeText(Buffer.from([0xff, 0xfe, 0x61, 0])).code, "encoding");
  assert.equal(decodeText(Buffer.from([0x63, 0xe9])).code, "encoding");
  assert.deepEqual(eolOf("a\r\nb\r\n"), { eol: "crlf", mixed: false });
  assert.deepEqual(eolOf("a\nb\r\nc\n"), { eol: "lf", mixed: true });
  assert.deepEqual(eolOf("a"), { eol: "lf", mixed: false });
  assert.equal(toDisk("a\nb\n", { eol: "crlf" }).toString(), "a\r\nb\r\n");
  assert.equal(toDisk("a\r\nb", { eol: "lf" }).toString(), "a\nb");
  assert.deepEqual([...toDisk("x", { bom: true })], [0xef, 0xbb, 0xbf, 0x78]);
});

test("parseStatus / markersOf: letters, collapsed folders, the project's prefix", () => {
  const out = [" M a.txt", "?? new/", "!! ignored/", " D gone.txt", "R  b.txt", "old.txt", " M src/lib/x.ts", "UU c.txt", "!! x.log", ""].join("\0");
  const e = parseStatus(out);
  assert.deepEqual(e.find((x) => x.path === "b.txt"), { path: "b.txt", letter: "R", dir: false });
  assert.deepEqual(e.find((x) => x.path === "new"), { path: "new", letter: "?", dir: true });
  const m = markersOf(e, "");
  assert.equal(m.children.get("a.txt").letter, "M");
  assert.equal(m.children.get("gone.txt").gone, true);
  assert.equal(m.children.get("ignored").ignored, true);
  assert.equal(m.children.get("src").changed, true);
  assert.equal(m.children.get("c.txt").letter, "U");
  assert.equal(markersOf(e, "new/deeper").self, "?");
  assert.equal(markersOf(e, "ignored").self, "!");
  assert.deepEqual(parseStatus(" M app/a.txt\0 M other/b.txt\0", "app/").map((x) => x.path), ["a.txt"]);
});

test("tree: .git hidden, git markers, .gitignore respected, toggle shows ignored", skip, async () => {
  const t = await code.tree("demo", "");
  const by = Object.fromEntries(t.entries.map((e) => [e.name, e]));
  assert.equal(t.git, true);
  assert.equal(by[".git"], undefined);
  assert.equal(by["a.txt"].git, "M");
  assert.equal(by["new.txt"].git, "?");
  assert.equal(by["gone.txt"].gone, true);
  assert.equal(by["gone.txt"].git, "D");
  assert.equal(by["src"].kind, "dir");
  assert.equal(by["src"].changed, true);
  assert.equal(by["debug.log"], undefined);
  assert.equal(by["ignored"], undefined);
  assert.equal(t.entries[0].kind, "dir"); // folders first
  const all = await code.tree("demo", "", { ignored: true });
  const by2 = Object.fromEntries(all.entries.map((e) => [e.name, e]));
  assert.equal(by2["debug.log"].ignored, true);
  assert.equal(by2["ignored"].ignored, true);
  const inner = await code.tree("demo", "ignored", { ignored: true });
  assert.equal(inner.entries[0].ignored, true); // inherits the folder's
  const lib = await code.tree("demo", "src/lib");
  assert.equal(lib.entries.find((e) => e.name === "x.ts").git, "M");
});

test("tree: capped per folder, refusals", skip, async () => {
  const many = path.join(repo, "ignored", "many");
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < MAX_ENTRIES + 5; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), "");
  const t = await code.tree("demo", "ignored/many", { ignored: true });
  assert.equal(t.entries.length, MAX_ENTRIES);
  assert.equal(t.more, 5);
  assert.equal((await err(code.tree("demo", "a.txt"))).code, "not-dir");
  assert.equal((await err(code.tree("demo", "nope"))).code, "missing");
  assert.equal((await err(code.tree("demo", ".git"))).code, "git-dir");
  assert.equal((await err(code.tree("demo", "../outside"))).code, "bad-path");
  assert.equal((await err(code.tree("nofolder", ""))).code, "no-folder");
  assert.equal((await err(code.tree("other", ""))).code, "unknown-project");
});

test("files: tracked and untracked names, not ignored ones, not deleted ones", skip, async () => {
  const { files } = await code.files("demo");
  for (const f of ["a.txt", "new.txt", "src/lib/x.ts", ".gitignore"]) assert.ok(files.includes(f), f);
  for (const f of ["debug.log", "ignored/cache.txt", "gone.txt"]) assert.ok(!files.includes(f), f);
});

test("file: text with its sha, line endings, BOM and git letter", skip, async () => {
  const a = await code.file("demo", "a.txt");
  assert.equal(a.content, "one\ntwo\nthree\n");
  assert.equal(a.sha, sha256(R("a.txt")));
  assert.equal(a.eol, "lf");
  assert.equal(a.git, "M");
  assert.equal(a.encoding, "utf-8");
  const c = await code.file("demo", "crlf.txt");
  assert.equal(c.eol, "crlf");
  assert.equal(c.content, "one\r\ntwo\r\n");
  const b = await code.file("demo", "bom.txt");
  assert.equal(b.bom, true);
  assert.equal(b.content, "bom\n");
  assert.equal((await code.file("demo", "new.txt")).git, "?");
});

test("file: refusals (binary, encoding, too big, folder, missing, .git, links out of the folder)", skip, async () => {
  assert.deepEqual(await err(code.file("demo", "bin.dat")), { code: "binary", status: 415, extra: {} });
  assert.equal((await err(code.file("demo", "utf16.txt"))).code, "encoding");
  assert.equal((await err(code.file("demo", "latin1.txt"))).code, "encoding");
  const big = await err(code.file("demo", "big.txt"));
  assert.equal(big.code, "too-big");
  assert.equal(big.status, 413);
  assert.equal((await err(code.file("demo", "src"))).code, "not-file");
  assert.equal((await err(code.file("demo", "nope.txt"))).code, "missing");
  assert.equal((await err(code.file("demo", ""))).code, "bad-path");
  assert.equal((await err(code.file("demo", ".git/config"))).code, "git-dir");
  assert.equal((await err(code.file("demo", "../outside/secret.txt"))).code, "bad-path");
  if (junction) {
    assert.equal((await err(code.file("demo", "out/secret.txt"))).code, "unsafe");
    assert.equal((await err(code.tree("demo", "out"))).code, "unsafe");
  }
});

test("save: writes in place, keeps CRLF and BOM, answers the new sha; unchanged is a no-op", skip, async () => {
  const c = await code.file("demo", "crlf.txt");
  const r = await code.save("demo", { path: "crlf.txt", content: "one\ntwo\nadded\n", baseSha: c.sha });
  assert.equal(r.ok, true);
  assert.equal(R("crlf.txt").toString(), "one\r\ntwo\r\nadded\r\n");
  assert.equal(r.sha, sha256(R("crlf.txt")));
  const b = await code.file("demo", "bom.txt");
  await code.save("demo", { path: "bom.txt", content: "bom\nmore", baseSha: b.sha });
  assert.deepEqual([...R("bom.txt").subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(R("bom.txt").subarray(3).toString(), "bom\nmore");
  const a = await code.file("demo", "a.txt");
  const same = await code.save("demo", { path: "a.txt", content: a.content, baseSha: a.sha });
  assert.equal(same.unchanged, true);
  assert.deepEqual(fs.readdirSync(repo).filter((f) => f.endsWith(".ldcode-tmp")), []); // no temporary file left behind
});

test("save: conflict when the file changed on disk (409 with the current sha)", skip, async () => {
  const a = await code.file("demo", "a.txt");
  W("a.txt", "changed elsewhere\n");
  const e = await err(code.save("demo", { path: "a.txt", content: "mine\n", baseSha: a.sha }));
  assert.equal(e.code, "conflict");
  assert.equal(e.status, 409);
  assert.equal(e.extra.sha, sha256(R("a.txt")));
  assert.equal(R("a.txt").toString(), "changed elsewhere\n"); // untouched
});

test("save: refusals (new file, folder, binary, encoding, too big, .git, bad body, links)", skip, async () => {
  const sha = "0".repeat(64);
  assert.equal((await err(code.save("demo", { path: "brand-new.txt", content: "x", baseSha: sha }))).code, "missing");
  assert.ok(!fs.existsSync(path.join(repo, "brand-new.txt")));
  assert.equal((await err(code.save("demo", { path: "src", content: "x", baseSha: sha }))).code, "not-file");
  assert.equal((await err(code.save("demo", { path: "bin.dat", content: "x", baseSha: sha256(R("bin.dat")) }))).code, "binary");
  assert.equal((await err(code.save("demo", { path: "utf16.txt", content: "x", baseSha: sha256(R("utf16.txt")) }))).code, "encoding");
  assert.equal((await err(code.save("demo", { path: "big.txt", content: "x", baseSha: sha }))).code, "too-big");
  const a = await code.file("demo", "a.txt");
  assert.equal((await err(code.save("demo", { path: "a.txt", content: "a".repeat(MAX_FILE + 1), baseSha: a.sha }))).code, "too-big");
  assert.equal((await err(code.save("demo", { path: "a.txt", content: "nul\0inside", baseSha: a.sha }))).code, "binary");
  assert.equal((await err(code.save("demo", { path: ".git/config", content: "x", baseSha: sha }))).code, "git-dir");
  assert.equal((await err(code.save("demo", { path: "../outside/secret.txt", content: "x", baseSha: sha }))).code, "bad-path");
  for (const body of [null, {}, { path: "a.txt", content: 1, baseSha: a.sha }, { path: "a.txt", content: "x", baseSha: "abc" }]) assert.equal((await err(code.save("demo", body))).code, "bad-request");
  if (junction) {
    assert.equal((await err(code.save("demo", { path: "out/secret.txt", content: "pwned", baseSha: sha256(fs.readFileSync(path.join(outside, "secret.txt"))) }))).code, "unsafe");
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside\n");
  }
  assert.equal(R("a.txt").toString(), a.content);
});

/** An HTTP server around a code API whose local check is the deck's real one (server/guard.mjs isLocal, as settings.mjs uses). */
async function serve() {
  let guard = null;
  const api = createCode({ projectOf: (pid) => (pid === "demo" ? { id: "demo", repoPath: repo } : null), writeGuard: guardOk, isLocal: (req) => guard.isLocal(req) });
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const m = /^\/api\/p\/([\w-]+)(\/.*)$/.exec(url.pathname);
    url.pathname = "/api" + m[2];
    if (!(await api.handle(req, res, url, m[1]))) { res.writeHead(404); res.end(); }
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  guard = createGuard({ port: srv.address().port });
  return { srv, base: `http://127.0.0.1:${srv.address().port}/api/p/demo/code` };
}

test("HTTP: every route is local-only, reads included (a tunnel or proxy in front is refused)", skip, async () => {
  const { srv, base } = await serve();
  try {
    const a = await (await fetch(`${base}/file?path=a.txt`)).json(); // straight from this machine: fine
    assert.equal(typeof a.sha, "string");
    for (const h of [{ "x-forwarded-for": "203.0.113.9" }, { forwarded: "for=203.0.113.9" }, { "cf-connecting-ip": "203.0.113.9" }]) {
      for (const [path, init] of [
        ["tree?dir=", {}],
        ["tree?dir=&ignored=1", {}],
        ["files", {}],
        ["file?path=a.txt", {}],
        ["file?path=.env", {}],
        ["save", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "good" }, body: JSON.stringify({ path: "a.txt", content: "remote\n", baseSha: a.sha }) }],
      ]) {
        const r = await fetch(`${base}/${path}`, { ...init, headers: { ...(init.headers || {}), ...h } });
        assert.equal(r.status, 403, `${path} ${JSON.stringify(h)}`);
        const j = await r.json();
        assert.deepEqual(j, { error: "local-only" }); // no listing, no content, no sha
      }
    }
    assert.notEqual(R("a.txt").toString(), "remote\n");
  } finally {
    srv.closeAllConnections();
    await new Promise((ok) => srv.close(ok));
  }
});

test("HTTP: the write guard, JSON only, methods, error bodies", skip, async () => {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const m = /^\/api\/p\/([\w-]+)(\/.*)$/.exec(url.pathname);
    url.pathname = "/api" + m[2];
    if (!(await code.handle(req, res, url, m[1]))) { res.writeHead(404); res.end(); }
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${srv.address().port}/api/p/demo/code`;
  try {
    const a = await (await fetch(`${base}/file?path=a.txt`)).json();
    assert.equal(a.canWrite, true);
    const body = JSON.stringify({ path: "a.txt", content: "via http\n", baseSha: a.sha });
    let r = await fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, "not-allowed");
    r = await fetch(`${base}/save`, { method: "POST", headers: { "content-type": "text/plain", "x-csrf-token": "good" }, body });
    assert.equal(r.status, 415);
    r = await fetch(`${base}/save`, { headers: { "x-csrf-token": "good" } });
    assert.equal(r.status, 405);
    r = await fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "good" }, body: "{not json" });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "good" }, body });
    assert.equal(r.status, 200);
    assert.equal(R("a.txt").toString(), "via http\n");
    r = await fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "good" }, body }); // same base sha again
    assert.equal(r.status, 409);
    const c = await r.json();
    assert.equal(c.error, "conflict");
    assert.equal(c.sha, sha256(R("a.txt")));
    r = await fetch(`${base}/file?path=bin.dat`);
    assert.deepEqual([r.status, (await r.json()).error], [415, "binary"]);
    r = await fetch(`${base}/tree?dir=..`);
    assert.equal(r.status, 400);
    r = await fetch(`${base}/file`, { method: "POST" });
    assert.equal(r.status, 405);
  } finally {
    srv.closeAllConnections();
    await new Promise((ok) => srv.close(ok));
  }
});
