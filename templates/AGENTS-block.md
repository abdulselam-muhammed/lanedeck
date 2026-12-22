<!-- lanedeck:start -->
<!-- lanedeck rules: 3 -->
This project is tracked with lanedeck. Read `.lanedeck/PROTOCOL.md` before working.
Keep one task file per task in `.lanedeck/inbox/` (`## Steps`, `## Q<n> — ...` questions, `## Result`) and keep `.lanedeck/map.md` current.
Every question you write comes with its options and your recommendation: `**Options:**` (`- A) ...`) and `**Suggested:** A — reason`.
A subagent never edits `map.md`; it ends its final report with `Map changes:` (step, new state, PR; or `none`). The parent applies each subagent's changes to `map.md` as soon as that subagent finishes; an agent with no parent updates it whenever a step changes state.
Never delete a line a human wrote in `map.md` or `glossary.md`; ask instead of guessing.
`.lanedeck/handoff.md` holds what files do not say (decisions and why, pitfalls, how to verify, open questions; never secrets) and is loaded at every session start. Write an important decision there when you make it. When lanedeck or the user says the session is big, run `/lanedeck:handoff` and start a new session.
<!-- lanedeck:end -->
