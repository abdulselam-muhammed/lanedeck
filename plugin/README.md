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
| `doctor` | on request | Validates `.lanedeck/` against the protocol and prints fixes (read-only unless you agree). |

## Rules the plugin teaches

- Every question an AI writes carries its options and a suggestion (`**Options:**`, `**Suggested:** A — reason`), so the dashboard can show it and copy `Q1: A` in one click.
- The agents keep `.lanedeck/map.md` current, never the human. A subagent never edits it and ends its final report with `Map changes:`; the parent applies each subagent's changes as soon as that subagent finishes; an agent with no parent updates it whenever a step changes state.

All skills are namespaced: `/lanedeck:init`, `/lanedeck:doctor`, and so on.

## Hook: subagents report their map changes

The plugin ships one hook, `SubagentStop` (`hooks/hooks.json`, script `scripts/subagent-map-changes.mjs`, Node only, no dependencies). In a project that has `.lanedeck/map.md`, when a subagent finishes without a `Map changes:` line in its last message, it is blocked ONCE with a short message telling it to end its report with a `Map changes:` section. It never blocks twice (it respects `stop_hook_active`), never blocks outside lanedeck projects, and never reads or prints file contents. To turn it off, disable the plugin's hooks or remove `hooks/hooks.json`.

## Optional session reminder (not enabled)

If you want Claude reminded at every session start, add this to your project's `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "test -d .lanedeck && echo 'This project uses lanedeck: follow .lanedeck/PROTOCOL.md and keep one task file per task in .lanedeck/inbox/.' || true"
          }
        ]
      }
    ]
  }
}
```
