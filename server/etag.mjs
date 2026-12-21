// JSON answers with an ETag: a page that already holds the same body gets an empty 304 instead of the body again.
// The tag is a hash of the exact text sent, so it changes exactly when the body does (fields that move on every call,
// such as a server clock, have to stay out of a body that should ever answer 304).
import { createHash } from "node:crypto";

/** The weak tag of a body text. */
export const etagOf = (text) => `W/"${createHash("sha1").update(text).digest("base64url").slice(0, 22)}"`;

/** Does the request's If-None-Match name this tag (or *)? */
export function fresh(req, tag) {
  const h = String(req.headers["if-none-match"] ?? "");
  if (!h) return false;
  return h.split(",").map((s) => s.trim()).some((t) => t === "*" || t === tag || t.replace(/^W\//, "") === tag.replace(/^W\//, ""));
}

/** 200 with the JSON body and its ETag, or 304 when the page has it already. `extra`: more headers. Returns the body size sent. */
export function sendJsonTagged(req, res, body, status = 200, extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const tag = etagOf(text);
  const head = { etag: tag, "cache-control": "no-cache", "x-content-type-options": "nosniff", ...extra };
  if (status === 200 && fresh(req, tag)) {
    res.writeHead(304, head);
    res.end();
    return 0;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...head });
  res.end(text);
  return text.length;
}
