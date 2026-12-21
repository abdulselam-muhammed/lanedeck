// Guards against React hydration errors (#418): the first client render must equal the server HTML, so a
// useState initializer must never read browser-only state (localStorage, Notification, window, navigator...).
// Such values belong in a useEffect that runs after mount. (Date.now() is allowed: it only feeds data that
// arrives after mount, never anything the server renders.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "src");
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.tsx?$/.test(e.name)) files.push(p);
  }
})(root);

const BROWSER_ONLY = /\b(localStorage|sessionStorage|lsRead|pstore\.get|window\.|document\.|navigator\.|matchMedia|Notification|notifySupported|desktopNotify\w*)\b/;

test("no useState/useRef initializer reads browser-only state during render", () => {
  const bad = [];
  for (const f of files) {
    fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => {
      const m = line.match(/\buse(?:State|Ref)(?:<[^>]*>)?\((.*)$/);
      if (m && /^\s*\(\)\s*=>/.test(m[1]) && BROWSER_ONLY.test(m[1])) bad.push(`${path.relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], "read browser-only state in a useEffect instead:\n" + bad.join("\n"));
});

// The server renders with Node's default locale, the browser with its own: a date/time/number formatted with no explicit locale
// reads differently on the two sides (Arabic digits in an Arabic browser, 12 h vs 24 h clocks) and hydration fails (#418, #106).
test("no render formats a date or number with the browser's own locale", () => {
  const bad = [];
  const NO_LOCALE = /\.toLocale(?:Date|Time)?String\(\s*(?:\)|undefined\b|\[\s*\])|\bIntl\.\w+\(\s*(?:\)|undefined\b|\[\s*\])/;
  for (const f of files) {
    fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => { if (NO_LOCALE.test(line)) bad.push(`${path.relative(root, f)}:${i + 1}: ${line.trim()}`); });
  }
  assert.deepEqual(bad, [], "pass an explicit locale (\"en-GB\", or ar-u-nu-latn for Arabic with Latin digits):\n" + bad.join("\n"));
});

// useState(x) / useRef(x) with a plain (non-arrow) argument is evaluated during render just the same.
test("no useState/useRef argument reads browser-only state during render", () => {
  const bad = [];
  for (const f of files) {
    fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => {
      const m = line.match(/\buse(?:State|Ref)(?:<[^>]*>)?\(([^()]*(?:\([^()]*\)[^()]*)*)\)/);
      if (m && !/^\s*\(?\s*\)?\s*=>/.test(m[1]) && BROWSER_ONLY.test(m[1])) bad.push(`${path.relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], "read browser-only state in a useEffect instead:\n" + bad.join("\n"));
});
