---
name: handoff
description: Write or refresh .lanedeck/handoff.md so a new session can pick up the work. Use when the user types /lanedeck:handoff, or when lanedeck or the user says this session is big, in a project with a .lanedeck/ folder.
---

# lanedeck: hand the work over to the next session

Protocol version 1; `.lanedeck/PROTOCOL.md` ("handoff.md: the next session's notes") is the source of truth. Applies only when the project has `.lanedeck/`.

The SessionStart hook already rebuilds what files can tell the next session: branch, last commits, uncommitted files, `map.md` and the open tasks. So `handoff.md` holds ONLY what is in none of them, and you know it right now. Do not copy state into it.

## Do

1. Read `.lanedeck/handoff.md` if it exists. Keep what is still true, drop what is done or wrong; this is a refresh, not a pile.
2. Write `.lanedeck/handoff.md` from what you know of this session, short and factual, in this form (leave a section out when it has nothing):

```
<!-- lanedeck protocol: 1 -->
# Handoff
Written: 2026-12-22 14:05

## Decisions
- What was decided, and why.

## Pitfalls
- What failed or surprised you, and what to do instead.

## How to verify
- The exact commands or steps that show the work is right.

## Open questions
- What is undecided and who has to decide it.
```

   - `Written:` is the current date and time (read it from the system; do not guess).
   - One short line per item. Name files, commands and PR numbers; no story of the session.
   - Write it in the language the human uses with you; keep technical terms in English.
3. Secrets: never write a secret, token, password or environment value. Name an environment variable (`STRIPE_KEY`), never its value. Re-read what you wrote and remove anything that looks like one.
4. Check `.lanedeck/map.md`: if its `> now:` line no longer matches the work (finished, blocked, or something else started), fix it, and the step it names, following the `map` skill (translation lines for every language in `languages`). Leave it alone when it is right.
5. Do NOT commit, push or stage anything. `handoff.md` is git-ignored unless the project opted in; the human decides what is committed.
6. Finish by printing exactly this, so the human can paste it as the first message of the new session:

```
Read CLAUDE.md, .lanedeck/handoff.md, .lanedeck/map.md and the last 20 commits. Summarize where we are and what's next before doing anything.
```

   Then one line saying the new session is cheaper and better than continuing this one.
   When lanedeck's "New session" button runs this (in a one-turn fork of the session), it starts the new session and sends that message itself: then only say in one line that the file is written.

## Rules

- Never delete a line a human wrote in `map.md`; change its state instead.
- Do not repeat in `handoff.md` what `map.md`, the task files, git or the code already say.
- Not a replacement for the task file: the steps, questions and `## Result` still belong in `.lanedeck/inbox/<task>.md` (the `report` skill).
