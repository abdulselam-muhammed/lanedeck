import test from "node:test";
import assert from "node:assert/strict";
import { suggestionOf, isSuggestedLine, withoutSuggested } from "../server/question.mjs";
import { questionsOf } from "../server/protocol.mjs";

test("suggestion: option letter and reason", () => {
  assert.deepEqual(suggestionOf(["**Suggested:** A — we send little mail."]), { option: "A", text: "we send little mail." });
  assert.deepEqual(suggestionOf(["**Suggested:** b) cheaper"]), { option: "B", text: "cheaper" });
  assert.deepEqual(suggestionOf(["**Suggested:** C"]), { option: "C", text: "" });
});
test("suggestion: plain words name no option; missing or empty gives null", () => {
  assert.deepEqual(suggestionOf(["**Suggested:** Keep it as is"]), { option: "", text: "Keep it as is" });
  assert.equal(suggestionOf(["Why it matters.", "**Options:**", "- A) x"]), null);
  assert.equal(suggestionOf(["**Suggested:**"]), null);
  assert.equal(suggestionOf([]), null);
  assert.equal(isSuggestedLine("**Suggested:** A — x"), true);
  assert.equal(isSuggestedLine("Suggested A"), false);
});
test("questionsOf: carries the suggestion; old-format questions have none and do not crash", () => {
  const qs = questionsOf("# T\n\n## Q1 — Which?\nWhy.\n\n**Options:**\n- A) one\n- B) two\n\n**Suggested:** B — simpler.\n\n## Q2 — Old style\nJust text.\n\n**Answer:** yes\n");
  assert.deepEqual(qs.map((q) => [q.id, q.answered, q.suggested]), [["Q1", false, { option: "B", text: "simpler." }], ["Q2", true, null]]);
});
test("suggestion: only a single letter A-Z names an option", () => {
  assert.deepEqual(suggestionOf(["**Suggested:** 12 — no"]), { option: "", text: "12 — no" });
  assert.deepEqual(suggestionOf(["**Suggested:** AB — no"]), { option: "", text: "AB — no" });
  assert.deepEqual(suggestionOf(["**Suggested:** 1) first"]), { option: "", text: "1) first" });
  assert.deepEqual(suggestionOf(["**Suggested:** I think we keep it"]), { option: "", text: "I think we keep it" });
});
test("suggestion: lines inside fenced code blocks are ignored", () => {
  const lines = ["Example:", "```md", "**Suggested:** A — fake", "```", "**Suggested:** B — real"];
  assert.deepEqual(suggestionOf(lines), { option: "B", text: "real" });
  assert.equal(suggestionOf(["````", "```", "**Suggested:** A", "````"]), null);
  assert.equal(suggestionOf(["~~~", "**Suggested:** A", "~~~"]), null);
  assert.deepEqual(withoutSuggested(lines), ["Example:", "```md", "**Suggested:** A — fake", "```"]);
  const qs = questionsOf("## Q1 — T\n```\n**Suggested:** A — fake\n```\n**Suggested:** B — real\n");
  assert.deepEqual(qs[0].suggested, { option: "B", text: "real" });
  assert.equal(questionsOf("## Q1 — T\n```\n**Suggested:** A\n```\n")[0].suggested, null);
});
