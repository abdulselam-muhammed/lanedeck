// What the Issues page does to the HTML the shared markdown renderer (src/lib/inbox/markdown.ts) returns for a GitHub body or
// comment. That renderer escapes everything first, so only its own tags come back; this adds the one rule it leaves open: a link
// from GitHub text may only point to http(s). Anything else (file:, a drive path, a relative path that would resolve against
// this local server) is kept as plain text, never as a link.

/** `<a href="...">text</a>` -> text, unless the href is http(s). */
export function safeHtml(html) {
  return String(html).replace(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (all, href, text) => (/^https?:\/\//i.test(href) ? all : text));
}
