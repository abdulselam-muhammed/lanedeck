// LD Code's pure rules (no fs, no git): which relative paths are acceptable, how a file's bytes are judged (text or binary,
// UTF-8 or not, BOM, line endings), how the editor's text is turned back into the file's bytes, and how `git status
// --porcelain=v1 -z --ignored=matching` is read into per-entry markers. server/code/code.mjs does the I/O around them.
import crypto from "node:crypto";

export const MAX_FILE = 2 << 20; // 2 MB: the biggest file the editor opens or writes
export const MAX_ENTRIES = 2000; // entries listed per folder
export const MAX_PATH = 1024;
const SNIFF = 8000; // like git: a NUL byte in the first 8000 bytes means binary
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** An error the routes answer with its own status and code (the page shows the localized `code.err.<code>`). */
export const refuse = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, extra });

/** `.git` in any spelling Windows would accept for it (case, trailing dots or spaces). */
export const isGitName = (s) => /^\.git[. ]*$/i.test(s);

/**
 * The components of a project-relative path ("src/app.ts" -> ["src", "app.ts"]); "" is the root ([]).
 * Refused: not a string, too long, NUL, backslash, absolute or drive paths, empty / "." / ".." parts, a ":" (Windows alternate data
 * streams), a part ending in a dot or a space (Windows drops them, so "x." would name "x"), and any `.git` part.
 */
export function relParts(p) {
  if (typeof p !== "string" || p.length > MAX_PATH) throw refuse("bad-path");
  if (p === "") return [];
  if (/[\0\\:]/.test(p) || p.startsWith("/")) throw refuse("bad-path");
  const parts = p.split("/");
  for (const x of parts) {
    if (!x || x === "." || x === "..") throw refuse("bad-path");
    if (/[. ]$/.test(x)) throw refuse("bad-path");
    if (isGitName(x)) throw refuse("git-dir", 403);
  }
  return parts;
}

/**
 * What the bytes of a file are: { ok: true, text, bom } for UTF-8 text (the BOM, when there is one, is taken off the text), else
 * { ok: false, code: "binary" | "encoding" }. UTF-16/32 byte-order marks are named as another encoding, not as binary.
 */
export function decodeText(buf) {
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return { ok: false, code: "encoding" };
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = bom ? buf.subarray(3) : buf;
  if (body.subarray(0, SNIFF).includes(0)) return { ok: false, code: "binary" };
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body), bom };
  } catch {
    return { ok: false, code: "encoding" };
  }
}

/** The line endings of a text: "lf", "crlf" (the majority when both are there; `mixed` says so), "lf" when there is no line break. */
export function eolOf(text) {
  let crlf = 0, lf = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return { eol: crlf > lf ? "crlf" : "lf", mixed: crlf > 0 && lf > 0 };
}

/** The editor's text back into the file's bytes: every line break in the file's own style, the BOM put back when it had one. */
export function toDisk(content, { eol = "lf", bom = false } = {}) {
  let s = String(content).replace(/\r\n?/g, "\n");
  if (eol === "crlf") s = s.replace(/\n/g, "\r\n");
  const body = Buffer.from(s, "utf8");
  return bom ? Buffer.concat([BOM, body]) : body;
}

/** One marker for a porcelain XY pair: "?" untracked, "!" ignored, "U" conflicted, else the working-tree letter, else the index one. */
export function letterOf(x, y) {
  if (x === "?" && y === "?") return "?";
  if (x === "!" && y === "!") return "!";
  if (x === "U" || y === "U" || (x === "A" && x === y) || (x === "D" && x === y)) return "U";
  const c = y !== " " ? y : x;
  return c === "C" ? "A" : c === "T" ? "M" : c;
}

/**
 * `git status --porcelain=v1 -z [--ignored=matching]` -> [{ path, letter, dir }] with paths relative to the project folder (`prefix`:
 * the folder's place inside the repository, from `git rev-parse --show-prefix`; entries outside it are dropped). A collapsed
 * untracked or ignored folder comes as "dir/" and has `dir: true`.
 */
export function parseStatus(out, prefix = "") {
  const list = [];
  const parts = String(out).split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1];
    if (x === "R" || x === "C") i++; // the old path follows
    let p = e.slice(3);
    if (prefix) {
      if (!p.startsWith(prefix)) continue;
      p = p.slice(prefix.length);
    }
    const dir = p.endsWith("/");
    if (dir) p = p.slice(0, -1);
    if (!p) continue;
    list.push({ path: p, letter: letterOf(x, y), dir });
  }
  return list;
}

/**
 * The git markers of a folder's children, from the folder's status entries. `dir`: the folder ("" for the root).
 * -> { self, children: Map<name, { letter, ignored, changed, gone }> }: `self` is the letter of a collapsed "?" or "!" entry that
 * holds the folder itself (its children inherit it); `changed`: a sub-folder has changes below it; `gone`: a deleted tracked file
 * (it is in git but no longer on disk).
 */
export function markersOf(entries, dir) {
  const pre = dir ? dir + "/" : "";
  let self = null;
  const children = new Map();
  const get = (name) => { let c = children.get(name); if (!c) children.set(name, (c = { letter: null, ignored: false, changed: false, gone: false })); return c; };
  for (const e of entries) {
    if (dir && (e.path === dir || pre.startsWith(e.path + "/")) && (e.letter === "?" || e.letter === "!")) {
      // the folder itself (or one above it) is wholly untracked / ignored; an ignored folder wins over an untracked one
      if (self !== "!") self = e.letter;
      continue;
    }
    if (pre && !e.path.startsWith(pre)) continue;
    const rest = e.path.slice(pre.length);
    const slash = rest.indexOf("/");
    const c = get(slash === -1 ? rest : rest.slice(0, slash));
    if (slash === -1) {
      if (e.letter === "!") c.ignored = true;
      else { c.letter = e.letter; if (e.letter === "D") c.gone = true; }
    } else if (e.letter !== "!") c.changed = true;
  }
  return { self, children };
}

/** Folders first, then files; by name without case, numbers in order ("a2" before "a10"). */
export const byName = (a, b) => (a.kind === "dir") !== (b.kind === "dir") ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
