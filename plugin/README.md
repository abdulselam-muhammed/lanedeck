# lanedeck plugin for Claude Code

Skills that make Claude follow the lanedeck project protocol (version 1, see `docs/PROTOCOL.md` in the repo, and `.lanedeck/PROTOCOL.md` in each project).

## Install

In Claude Code:

```
/plugin marketplace add abdulselam-muhammed/lanedeck
/plugin install lanedeck@lanedeck
```

Or from your shell:

```
claude plugin marketplace add abdulselam-muhammed/lanedeck
claude plugin install lanedeck@lanedeck
```

`claude plugin install lanedeck@lanedeck --scope project` enables it for one repository only (`.claude/settings.json`), `--scope local` for you in that repository.

To try it from a local clone without installing anything: `claude --plugin-dir ./plugin`.

## Skills

| Skill | Invoked | What it does |
|---|---|---|
| `/lanedeck:init` | by you | Reads the repo and writes `.lanedeck/project.md`, `map.md`, `glossary.md`; questions go to `inbox/00-setup.md`. |
| `report` | automatically, in projects with `.lanedeck/` | One task file per task in `inbox/`: `## Steps` kept current, `## Q<n>` questions, `## Result`. |
| `map` | automatically | Updates the states in `map.md` after work is done or merged; keeps human edits. |
| `answers` | automatically | Acts on `**Answer:**` lines under questions, then removes the handled questions. |
| `/lanedeck:handoff` | by you, or when lanedeck says the session is big | Writes or refreshes `.lanedeck/handoff.md` (decisions and why, pitfalls, how to verify, open questions, a `Written:` line), fixes a stale `> now:` line in `map.md`, never commits, and prints the first message for the next session. |
| `doctor` | on request | Validates `.lanedeck/` against the protocol and prints fixes (read-only unless you agree). |

## Rules the plugin teaches

- Every question an AI writes carries its options and a suggestion (`**Options:**`, `**Suggested:** A — reason`), so the dashboard can show it and copy `Q1: A` in one click.
- The agents keep `.lanedeck/map.md` current, never the human. A subagent never edits it and ends its final report with `Map changes:`; the parent applies each subagent's changes as soon as that subagent finishes; an agent with no parent updates it whenever a step changes state.

All skills are namespaced: `/lanedeck:init`, `/lanedeck:doctor`, and so on.

## Hook: a session starts with the project's state and the handoff

`SessionStart` (matchers `startup`, `resume`, `clear`, `compact`; script `scripts/session-start.mjs`, Node only, no dependencies). In a project that has `.lanedeck/` (in the working folder or a parent up to the git root) it prints, and Claude Code adds to the session's context:

- the state rebuilt from the repository: the branch, the last 10 commits, the uncommitted files (the count and up to 15 names), `map.md`'s `> now:` line and the steps marked now or next, and the titles of the open inbox tasks;
- then `.lanedeck/handoff.md` if it exists, with the file's age.

The whole output stays under 9,000 characters (the handoff is cut last, with a note). It prints nothing outside a lanedeck project, each git call has a 1.5 second timeout, the run is cut off after about 2 seconds, any error is swallowed, and it always exits 0, so it never blocks a session. It reads files and runs read-only git commands; it writes nothing.

`handoff.md` is git-ignored by default (setup adds the line). A project that wants it in git sets `handoffInGit: true` in its lanedeck config (Settings, Projects).

## Hook: subagents report their map changes

The plugin ships one hook, `SubagentStop` (`hooks/hooks.json`, script `scripts/subagent-map-changes.mjs`, Node only, no dependencies). In a project that has `.lanedeck/map.md`, when a subagent finishes without a `Map changes:` line in its last message, it is blocked ONCE with a short message telling it to end its report with a `Map changes:` section. It never blocks twice (it respects `stop_hook_active`), never blocks outside lanedeck projects, and never reads or prints file contents. To turn it off, disable the plugin's hooks or remove `hooks/hooks.json`.
