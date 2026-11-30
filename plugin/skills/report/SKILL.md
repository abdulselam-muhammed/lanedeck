---
name: report
description: Keep one task file per task in .lanedeck/inbox/. Use at the start of ANY task in a project that has a .lanedeck/ folder, and while working on it, to create or update that task's file with its steps, questions and final result for the lanedeck dashboard.
---

# lanedeck: report each task

Applies only when the project has `.lanedeck/`. Protocol version 1 (1.1: content languages); `.lanedeck/PROTOCOL.md` is the source of truth.

## At the start of a task

Create `.lanedeck/inbox/<short-name>.md` (lowercase, dashes), or reopen the file of the same task. One file per task; never mix tasks, never rename a running task's file.

```
# Title of the task
**agent:** <id>        (only if you know your agent id)

## Steps
- [ ] first step
- [ ] second step
```

## While working

- Keep `## Steps` current: tick `- [x]` as steps finish. The checked share is the progress the human sees.
- When blocked or unsure, do not guess: add `## Q1 — the question`, then the next free ID (`Q2`...), and stop on that point. EVERY question MUST include its options and your recommendation, in exactly this form (the markers stay English in every language), so the human never has to invent the answer:

```
## Q1 — Which mail provider?
Why it matters, in one or two sentences.

**Options:**
- A) Postmark — simplest, paid per mail
- B) SES — cheapest, more setup

**Suggested:** A — we send little mail and want it working today.
```

- Options are lettered `A)`, `B)`, ...; `**Suggested:**` names one letter, a dash and the reason (if no option fits, suggest your own answer in plain words).
- Write it in ALL content languages (`##@ar Q1 — ...`, body in `lang-xx` blocks); letters and markers do not change.
- Update the file when something real changes, not on every edit. Do not spam.
- Work map: when you start the task, decide whether it changes `.lanedeck/map.md`. If you are a SUBAGENT, never edit `map.md`; end your final report with a `Map changes:` section (one line per change: step, new state, PR or reference; or `Map changes: none`). If you are the PARENT that started subagents, apply each subagent's map changes (skill `map`) as soon as THAT subagent finishes, not all at the end. If you have no parent, update `map.md` yourself whenever a step changes state (started, PR opened, merged, blocked).

## At the end

Add `## Result`: what was done, what was checked, what is left. Do not move, rename or archive the file yourself: the human archives finished tasks (by moving them to `inbox/_archive/`); the dashboard itself moves only `00-setup.md`.

## Rules

- Languages (protocol 1.1): read `languages` from the front matter of `project.md` (none = English only; the dashboard's setup prompt normally writes the list, English plus its interface language). Write every human-facing text in ALL languages listed in `languages` (same meaning, technical terms unchanged); never in only one. Use the translation lines (`> now@ar:`, `==@ar`, `-@ar`, `#@ar`, `##@ar Q1 — ...`) and `lang-xx` fenced blocks of PROTOCOL.md "Languages"; the state field is never translated.

- Files starting with `_` or inside `inbox/_archive/` are ignored by the dashboard; do not use them for live tasks.
- Never write secrets into these files.
