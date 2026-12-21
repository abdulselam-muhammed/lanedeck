import test from "node:test";
import assert from "node:assert/strict";
import { safeHtml } from "../src/lib/issues/render.mjs";

test("only http(s) links survive in rendered GitHub text", () => {
  const ok = '<p><a href="https://github.com/o/r/pull/3" target="_blank" rel="noreferrer">PR</a></p>';
  assert.equal(safeHtml(ok), ok);
  assert.equal(safeHtml('<a href="file:///etc/passwd" target="_blank" rel="noreferrer">x</a>'), "x");
  assert.equal(safeHtml('<a href="/api/settings" target="_blank" rel="noreferrer">s</a> and <a href="C:/x" target="_blank" rel="noreferrer">c</a>'), "s and c");
  assert.equal(safeHtml('<a href="javascript:alert(1)">j</a>'), "j");
});
