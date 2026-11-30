<!-- lanedeck:start -->
<!-- lanedeck rules: 2 -->
This project is tracked with lanedeck. Read `.lanedeck/PROTOCOL.md` before working.
Keep one task file per task in `.lanedeck/inbox/` (`## Steps`, `## Q<n> — ...` questions, `## Result`) and keep `.lanedeck/map.md` current.
Every question you write comes with its options and your recommendation: `**Options:**` (`- A) ...`) and `**Suggested:** A — reason`.
A subagent never edits `map.md`; it ends its final report with `Map changes:` (step, new state, PR; or `none`). The parent applies each subagent's changes to `map.md` as soon as that subagent finishes; an agent with no parent updates it whenever a step changes state.
Never delete a line a human wrote in `map.md` or `glossary.md`; ask instead of guessing.
<!-- lanedeck:end -->
