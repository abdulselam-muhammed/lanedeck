// The "**Suggested:** A — reason" line of a question (protocol: every question an AI writes lists its options and a suggestion).
// Pure text helpers, shared by the server (questionsOf) and the page (parseFile). Old-format questions simply have no suggestion.
// Lines inside fenced code blocks (``` or ~~~) are examples, never the question's own Options/Suggested lines.
const SUGGESTED = /^\s*\*\*Suggested\s*:\*\*\s*(.*\S.*)$/i;
const OPTION_HEAD = /^\(?([A-Za-z])\)?\s*(?:[—–:.)-]\s*|$)(.*)$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** Per line: true when it is plain text (not inside a fenced code block, and not a fence line). Fences close with the same character, at least as long. */
export function plainLines(lines) {
  let fence = null;
  return lines.map((l) => {
    const m = String(l).match(FENCE);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !String(l).replace(FENCE, "").trim()) fence = null;
      return false;
    }
    if (m) { fence = m[1]; return false; }
    return true;
  });
}

/** The suggestion of a question's lines: { option, text } (option "" when the line names no option), or null. */
export function suggestionOf(lines) {
  const plain = plainLines(lines);
  for (let i = 0; i < lines.length; i++) {
    if (!plain[i]) continue;
    const m = String(lines[i]).match(SUGGESTED);
    if (!m) continue;
    const raw = m[1].trim();
    const h = raw.match(OPTION_HEAD);
    // "A — reason" names option A (a single letter A–Z); a plain sentence ("Keep it as is") names none
    return h ? { option: h[1].toUpperCase(), text: h[2].trim() } : { option: "", text: raw };
  }
  return null;
}

/** The lines without the **Suggested:** line `suggestionOf` reads (the page shows it as its own highlighted line); fenced examples stay. */
export function withoutSuggested(lines) {
  const plain = plainLines(lines);
  return lines.filter((l, i) => !(plain[i] && SUGGESTED.test(String(l))));
}

/** True for a line `suggestionOf` would read (outside any fence it cannot know about: use `withoutSuggested` for a whole body). */
export const isSuggestedLine = (l) => SUGGESTED.test(String(l));
