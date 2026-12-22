# lanedeck

A local control room for working with AI coding agents: CI runners, machine load, Claude Code agents, GitHub PRs and a per-project work map, in one dashboard.

![lanedeck machine overview](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/machine-overview.png)

## Features

**Machine level** (everything on this computer and the machines next to it)

- **Overview**: load, devices, runners, active agents and open questions across all projects at a glance.
- **Machine load**: CPU, RAM and disk with alert thresholds, the main cause of a high load and a rough "when it ends" estimate. Windows adds kernel pools and per-process groups.
- **CI runners**: your org's self-hosted GitHub Actions runners (docker, local or over SSH), their jobs and the queue. Read-only: nothing is stopped or changed.
- **Agents**: a board of every Claude Code agent and subagent (needs you, working, waiting for a prompt, done), with a live log of each one and optional desktop notifications.
- **Devices**: this machine as detected, plus SSH machines you add, with a connection test.
- **Skills**: how to install the Claude Code plugin and what each skill does.
- **Settings**: language, direction, projects, monitoring thresholds, the remote access token.

**Project level** (one section per project you add)

- **Overview**: what the project is, active agents, inbox activity, open questions, the PR and branch state.
- **Questions**: the tasks your AI writes (`.lanedeck/inbox/`), their steps and the questions waiting for your answer.
- **Inbox**: one mail-like list for everything that needs your eyes: your AI agents' files and your GitHub notifications (see [Inbox](#inbox)).
- **Your work**: your open issues (with a marker when someone replied after you), your PRs grouped by what they wait for, and the reviews and mentions asked of you; the sidebar badge counts what needs you.
- **Merge board**: every open PR, live: where it stands, who it waits for, what failed, what merged, and conflicts down to the hunk.
- **Work map**: what is done, in progress, waiting and next, drawn from `.lanedeck/map.md`.
- **Files map**: the project's folders and files as a star map (2D, or 3D on a wide screen), with the links between your docs; click a doc to read it.
- **Git graph**: one source-control panel: branches, commits with their authors, changes, stage and commit, pull, push, stash. Every command that changes the repo is shown before it runs (stage and unstage run at once); nothing destructive exists (no force push, reset, rebase or discard).
- **LD Code**: a code editor for the project folder. Read-only until you allow editing, and a save shows the diff first. Works only on this machine.
- **Issues** and **Projects**: the repo's issues, and its GitHub Projects boards (move cards, add items, create a board).
- **Telegram**: an optional bot per project that answers questions about it (see [Telegram](#telegram-one-bot-per-project)).
- **Branch and status**: whether your local clone is behind the default branch on GitHub.
- **Project glossary**: the terms of the project, next to a built-in general glossary (English or Arabic).

More views are in [Screenshots](#screenshots).

## Inbox

New in 0.2.0: the Inbox is one list, like a mail inbox, for two kinds of items.

- **AI agents**: the files your agents write in `.lanedeck/inbox/`.
- **GitHub notifications**: mentions, replies, review requests, reviews on your PRs, assignments and state changes for the repos linked to your projects.

Items are grouped by day (Today, Yesterday, Earlier this week, Older). Tabs (All, AI agents, GitHub) and filter chips (Unread, Mentions, Replies, Reviews, Assigned, Status, Other) narrow the list. There is an "all projects" Inbox next to each project's own.

A GitHub row says what actually happened on the thread ("bob merged #12", "carol requested changes on #8", "alice mentioned you in #3"), read from the latest comment, the issue or PR state and, only when those do not explain the update, its timeline. GitHub's own `reason` field is why you are subscribed (it stays "mention" long after the mention), so it never words a row. Your own actions (you merged, you commented) are never counted as unread and are hidden by default. CI runs, releases, security alerts, invitations and threads you only watch go to the Other section, which is off by default.

- **Read state is local.** Marking an item read only changes lanedeck; nothing changes on GitHub.
- **Low load.** One server-side poller reads GitHub with conditional requests (a `304 Not Modified` is free) at GitHub's own `X-Poll-Interval`, and only while a lanedeck page is open; open tabs get the result pushed and never poll. `node scripts/sim-notify-load.mjs` shows the cost of one hour.
- **Missing scope.** Reading notifications needs the `notifications` scope on your `gh` login. If it is missing, the page says so and shows the fix: `gh auth refresh -h github.com -s notifications`.
- **Browser notifications** are optional and off by default; the browser asks for permission once.
- **Archive GitHub notifications (Gmail-style Done).** Hover a row and Archive it, select several, or Archive all read. The archive is local (lanedeck's data folder keeps the thread id and its `updated_at` at archive time); nothing is written to GitHub and it costs no GitHub call. Archived notifications leave the lists and the counts and show under Archived, next to archived agent files, each with Restore (or restore selected / all). A thread that gets new activity after you archived it comes back to the inbox by itself.
- **Archive.** AI-agent files can be archived, never deleted: Archive moves a file into `<inbox>/.archive/YYYY-MM/` with a small manifest (original path, when, by hand or automatic), and Inbox, then Archived, restores it to the exact original place (if that name is taken meanwhile, it is restored beside it with a suffix, never over it). Archive one file, select several, or archive the read files older than N days. Archived items do not count as unread or in the totals, and the agents never see the folder. Optional automatic archiving is off by default: set `autoArchiveDays` on a project (Settings, then Projects) and, at start and once a day, files last modified more than that many days ago are archived, except any file that still has an unanswered question.
- **Settings.** Settings, then Notifications: switch GitHub notifications on or off, choose the sections, hide or show your own actions (`hideSelf`), set the poll interval (30-3600 s) and the browser notifications. The same keys live under `notifications` in the config file.

![lanedeck Inbox](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/inbox.png)

## What's new in 0.2.7

- **New look.** A calmer design across the app, a quieter shell and a faint circuit-trace background in light and dark.
- **Session size.** Every main Claude Code session shows how big its context is and how close it is to automatic compaction, with warnings at 200K, 350K and 500K tokens, a banner when compaction is near, and an optional Telegram message.
- **One-click New session.** "+ New session" on a big session's card asks only for a name. It checks the session, writes `.lanedeck/handoff.md` through a one-turn fork, scans it for secrets, adds the rules if they are missing, then starts the next session with a first message that reads the project and sums up where you are, and opens it where the old one ran (Claude Desktop or a terminal). It never commits or pushes. See [New session](#new-session).
- **Plugin.** `/lanedeck:handoff` writes the handoff by hand, and a SessionStart hook shows it to the next session.
- **Agents board.** Each main session sits on top with its agents below it as a tree. Sessions archived or deleted in Claude Desktop are left off (Show archived brings them back), and any session can be hidden or removed from lanedeck.
- **claude CLI state** in the header: green when signed in, red with a short reason when not.
- **Fix:** an agent's last activity comes from its transcript, not the file's time, so old agents no longer look active.

| | |
|---|---|
| ![Agents board: each main session with its context gauge, its agents as a tree below](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/session-tree.png) | ![The banner when compaction is near](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/context-banner.png) |

New session needs the claude CLI signed in with a Claude subscription. Opening the new session in Claude Desktop is tested on Windows; on macOS it is not tested yet.

## What's new in 0.2.6

- **Work map in English.** The map runs from left to right in a left-to-right interface; in Arabic it still runs from right to left. Changing the direction or the language in Settings turns an open map round without a reload.
- **Machine load.** The Windows memory values sit right under their labels.

If you moved cards by hand in an English interface, press **Auto layout** once on that map.

## What's new in 0.2.5

There was no 0.2.4 on npm; this release holds everything since 0.2.3.

- **New layout.** The sidebar is grouped into AI agents, GitHub, Communication and Machine, with thin scrollbars everywhere. The project you pick stays current on every page, and switching keeps you in the same section.
- **Git graph.** Commits, branches, tags and uncommitted work on coloured lanes with the authors' pictures; commit details and diffs; stage, unstage and commit; fetch, fast-forward pull, push, stash, pop, new branch or tag, checkout, and delete of a merged branch. You see the exact commands and confirm before they run (stage and unstage run at once). There is no force push, reset, rebase or discard.
- **LD Code.** A code editor with an explorer, tabs, search and git markers. Files open read-only; saving shows the diff, asks again, and is refused if the file changed on disk meanwhile. It answers only on this machine.
- **Files map.** The project as a star map of folders and files, in 2D or 3D, with the links between Markdown files and a reader.
- **Issues and Projects.** Browse, filter and open issues; see GitHub Projects boards, move cards, add items and create a board. Boards need the `project` scope: `gh auth refresh -s project,read:project`.
- **Agents board.** Cards by state, a live terminal-like log of any agent, and optional desktop notifications when one finishes or needs you.
- **Telegram, one bot per project** (optional). Answer waiting questions with buttons, use `/questions`, `/agents`, `/status` and `/prs`, or chat with an assistant that sees only that project's lanedeck data and can pass a message to a session. Off by default, quiet, and never with a permission bypass.
- **Much lighter.** Pages share one live connection instead of polling: with 50 agents, an idle Agents page went from about 1.8 MB to 17 kB a minute.
- **Projects set themselves up from git.** The GitHub repo and the default branch are detected from the folder's remote, even when it is added later, and project settings apply without a restart.
- **Fixes.** WSL or docker not answering is shown with the last reading instead of loading forever, and a runner container with a large disk layer no longer times out; an agent that handed back early in a very long transcript shows as done; setup finishes even if the AI forgot to tick its step; a failed rules update is retried; reloading a config file that lacks some sections no longer fails.

## What's new in 0.2.3

- Agents that handed their report back show as done (100%), even if they are nudged or stopped afterwards; "stopped before finishing" is kept for agents that never handed back, and an agent resumed after its hand-back is judged as usual. A repeated action (several hand-backs) shows once with its count.
- The Branch column shows the branch an agent actually worked on (its worktree, from its own edits and `git -C` / `cd` commands) and marks a guess "from session".
- The merge board no longer fails when a PR's branch is deleted between reading the list and fetching.
- Phone widths: the inbox file page no longer overflows sideways, tab bars scroll inside themselves, and dialogs stay fully visible down to 320px.
- Setup: the setup file finishes by itself once the AI has written `project.md` and `map.md`; there is no "review the map" step for you any more, and the file stays in the inbox (with its questions on the Questions page) while a question is unanswered.
- Content languages: when none are set, a project uses English plus the dashboard's interface language (`[en, ar]` for an Arabic dashboard), so questions and the map show in your language.
- New rules for AI agents, written into the protocol, the setup prompt, the AGENTS.md / CLAUDE.md block and the plugin skills: every question comes with **Options** and a **Suggested** answer (the Questions page shows it, with a one-click "copy Q1: A"), and agents keep the work map current (subagents report `Map changes:`, the parent applies them as each one finishes). The plugin adds a `SubagentStop` hook that reminds a subagent that changed something to report its map changes.
- Existing projects get these rules too: the dashboard refreshes an unchanged `.lanedeck/PROTOCOL.md` and the lanedeck block in AGENTS.md / CLAUDE.md to the current version, and offers an Update button (with a backup) when you edited them. It never touches a file mid-rebase or merge, never downgrades rules written by a newer lanedeck, and can be turned off per project ("Keep the lanedeck rules current by itself" in Settings → Projects).

## What's new in 0.2.2

- GitHub notifications now describe what actually happened (merged, closed, reopened, comment, review and so on). Only real @mentions count as mentions, your own actions show as "You..." and are hidden by default, every notification type is handled, and there is a new optional "Other" section.
- PR board fixes: a merge that happens between two reads, and the first merge, are now shown correctly.
- Agents page: a detail page per agent, the Branch column is filled, a time window setting (24h, 48h or 7d), and hide or unhide agents (this never touches Claude Code's own files).
- Inbox Archive is now a fourth tab. Agent files are moved to `.archive`, never deleted, and can be restored to their original path; optional auto-archive is off by default. GitHub notifications can be archived locally, Gmail-style, and return by themselves on new activity.
- The browser's native dialogs (confirm, alert, prompt) are replaced by in-app dialogs.

## What's new in 0.2.1

- The branch page no longer shows "GitHub unreachable" when the data is unchanged (a `304` is now handled as success).
- GitHub request budget fixes: the default is 1500 requests per hour, the fair share is split only among active callers, Settings, then Monitoring shows usage per caller, and the board polls more slowly when no page is open.
- Inbox GitHub notifications poll only while a page is open and are pushed to the tabs over the existing event stream (0 GitHub calls with no page open).

## What's new in 0.2.0

- The unified Inbox (AI agents and GitHub notifications in one list, see above).
- A new Inbox screenshot and `gh auth refresh` guidance for a missing `notifications` scope.
- A project folder that does not exist yet no longer logs a watcher error on startup.

## Install

Requirements:

- Node 20 or newer
- `git`
- the [GitHub CLI](https://cli.github.com/) (`gh`), logged in (`gh auth login`): the PR board and runners read GitHub through it
- optional: WSL with docker (Windows) or a native `docker` (Linux/macOS) for the local CI runners panel; `ssh` for remote machines

Run it without installing, or install it once:

```bash
npx lanedeck
# or
npm i -g lanedeck
lanedeck
```

Open <http://127.0.0.1:4280>. Options: `--port <n>`, `--host <addr>` (a non-loopback host needs `server.accessToken` in the config), `--help`. The environment variables `PORT`, `LANEDECK_HOST` and `LANEDECK_CONFIG` work too.

### From source

```bash
git clone https://github.com/abdulselam-muhammed/lanedeck.git
cd lanedeck
npm ci
npm run build
npm start
```

Open <http://127.0.0.1:4280>. `npm run dev` runs a development server instead.

The deck starts with defaults and no project. Open Settings, then Projects, then Add project, pick a local folder and it fills in the repo, branch and CI checks.

## Configuration

One JSON file, deep-merged over generic built-in defaults:

| OS | Default path |
|---|---|
| Windows | `%APPDATA%\lanedeck\config.json` |
| Linux | `$XDG_CONFIG_HOME/lanedeck/config.json` or `~/.config/lanedeck/config.json` |
| macOS | `~/.config/lanedeck/config.json` |

Set `LANEDECK_CONFIG` to use another file (it must exist). Copy [`config.example.json`](https://github.com/abdulselam-muhammed/lanedeck/blob/main/config.example.json) to the path above and edit it, or use the **Settings** page, which edits the same file (atomically, keeping the last 20 backups). A bad value stops the server with a message naming the key.

| Key | Meaning |
|---|---|
| `server` | `port` (the `PORT` env var wins), `host` (default `127.0.0.1`), `allowedHosts`, `accessToken`, `allowUnauthenticatedRemote` |
| `tools` | `gh`, `git` and `claude` (the Claude Code CLI, used only to chat from Telegram) paths; `null` = found on `PATH` |
| `machine` | `wslDistro`, `ciContainer`, `runnerImage` / `runnerName` / `teamName` (regex sources), `localLabel`, `thresholds`, `remoteThresholds`, `machines` (`[{ id, label, sshAlias }]`) |
| `github` | `org` (for the runners and jobs page), `rateBudgetPerHour` |
| `projects[]` | `id`, `name`, `repoPath`, `repo` (`owner/name`), `defaultBranch`, `gateCheck`, `inboxDir`, `claudeProjectDir`, `me`, `reviewers[]`, `boardFiles`, `reviewMarkers`, `holds`, `profile`, `autoArchiveDays` |
| `ui` | `lang` (`en` or `ar`), `dir` (`ltr` or `rtl`), `title`, `brand`, `runnerPrefix` |

Environment overrides: `PORT`, `INBOX_DIR`, `CLAUDE_PROJECT_DIR`.

**Profiles.** A project may name a `profile`: a folder `<config folder>/profiles/<name>/profile.json` (next to `config.json`, or next to the default config file when `LANEDECK_CONFIG` points elsewhere) with project-specific wording and a glossary. Without one the deck uses neutral text.
Every text value in a profile may be a plain string or a pair in both languages, and the deck shows the one that matches
`ui.lang` (falling back to the other language when one is missing):

```json
{
  "text": { "nav.flow": { "en": "Progress map", "ar": "..." } },
  "flowLabels": { "done": { "en": "Done and merged", "ar": "..." } },
  "glossary": [{ "title": { "en": "Reviews", "ar": "..." }, "entries": [{ "terms": [{ "term": "PASS", "meaning": { "en": "the plan is approved", "ar": "..." } }] }] }]
}
```

## Telegram (one bot per project)

Each project can talk to you through its **own** Telegram bot (never one bot shared by several projects). Set it up on the project's Telegram page (sidebar, under Communication):

1. In Telegram open `@BotFather`, send `/newbot` and follow the questions. Copy the token it gives you.
2. Paste the token in the project's Telegram section and press **Connect**. lanedeck checks it with `getMe` and shows the bot's `@username`.
3. Open the shown `t.me/<bot>?start=<code>` link (or send `/start <code>` to the bot) from your private chat. The first private chat with the one-time code is bound to the project; any other chat is ignored.
4. **Send test message** checks the path; **Disconnect** removes the token and the chat.

**The bot is quiet.** It talks only when you ask it, or about something you asked for: answers to your messages and fast commands, follow-ups (work the assistant passed to a session with `send_to_session`, a queued message that ran later, a long answer that finished after you left the chat; each is one message replying to your original message), and a question that needs you. It never announces "agent done", "PR ready" or "CI failed": those notifications stay in lanedeck (toasts, inbox, board). Older configs with an `events` object stay valid; the keys are ignored.

When you send a message the bot reacts to it with 👀 and shows "typing..." while it works. There is no placeholder message, no streamed edits and no Stop button: the answer is one clean message (split only past Telegram's 4096 characters) that replies to yours, and the reaction becomes 👍 (or 😢 plus a short error line if it failed). `/stop` stays a command. A chat or bot that cannot react simply keeps working without the reaction.

A waiting question arrives with its options as buttons (the suggested one is marked with a star). Pressing a button writes the `**Answer:**` line into the question's inbox file, exactly as if you had typed it, and the message changes to "Answered: X". You can also reply to the message with your own text. A button for a question that is no longer open answers politely and writes nothing.

The token is stored only in your local lanedeck config file (never in the project's `.lanedeck/` folder, never in git) and is never sent back to the browser or written to a log. The bridge only talks to `api.telegram.org` over HTTPS, using long polling (no public URL or webhook is needed). The paired chat, the update offset and which questions were already sent live in `telegram-state.json` next to the config file.

### Chat with the AI from Telegram (off by default)

On the project's Telegram page, **Allow chatting with the AI from Telegram** lets a message you send to the bot reach the project's **lanedeck assistant**; the answer comes back to the chat as one message when it is ready (reaction and typing while it works, see above).

- **The lanedeck assistant (one per project):** a Claude Code session that lanedeck owns and resumes for every message. It answers from lanedeck's data about that one project through lanedeck's own MCP tools: `questions` and `answer` (the open questions, and answering one through the same writer as the buttons), `agents` and `agent_log`, `map`, `inbox`, `prs`, `ci`, `issues`, and `send_to_session` (it hands a message to one of your Claude Code sessions, waits for its answer and relays it). It never sees code or files: it runs in an empty folder (`<config folder>/telegram/agent/<project>/`) with no built-in tool at all (`--tools ""`), only the lanedeck MCP server (`--strict-mcp-config --mcp-config <per-run file>`), and only those tools pre-allowed (`--allowedTools mcp__lanedeck__...`), so it never needs a permission prompt; anything else is refused (`--permission-prompts none`). The project is fixed by lanedeck from the bot the message came through, with a per-run token: the model cannot reach another project. `/new` (or **Reset assistant** on the page) starts a fresh assistant conversation. It does not start new agents.
- **Without AI:** `/questions` (each open question with its buttons), `/agents`, `/status` and `/prs` are answered by lanedeck itself, from the same data.
- **Which session:** a reply to a bot message about a session (an earlier answer, the note that the assistant passed your message on) goes straight to that session. So does every message after you pick one with `/sessions` (the five most recent, as buttons; **Automatic** goes back to the assistant).
- **Busy sessions:** a session in the middle of a turn is not interrupted: the bot says so and offers **Queue it**; a queued message is sent when the session waits for a prompt again. One answer runs per project at a time. `/stop` stops it (only the process lanedeck started) and empties the queue. Each answer stops after the timeout set on the page (15 minutes by default).
- **How (a session):** lanedeck runs the Claude Code CLI in the session's own folder, with an argument list (never a shell) and the message on stdin: `claude -p --resume <session> --output-format stream-json --verbose --include-partial-messages --permission-prompts none`. A resumed run keeps the session id and adds the turn to the same transcript (no `--fork-session`). Your own permission settings apply; anything that would ask for a permission is refused, because nobody can answer that prompt from Telegram. There is never a permission bypass. The CLI is found on `PATH`, or set `tools.claude`.
- **Limit:** a Claude Code window that has the same session open shows the new turn only after it reloads.

Each run (time, session, ok or error) is logged in `telegram-state.json`, and the latest ones are shown on the Telegram page. Only the paired chat can send.

## Projects and the `.lanedeck` protocol

lanedeck follows the work of each project through a small folder of plain Markdown, `.lanedeck/`, in the project:

```
.lanedeck/
  project.md    what the project is
  map.md        the work map: done, now, waiting, next
  glossary.md   terms of this project
  inbox/        git-ignored; one task file per task, with steps and questions
```

The human and the AI write these files; the dashboard reads them and, only after you confirm, writes the setup files (`PROTOCOL.md`, `inbox/00-setup.md`, a line in `.gitignore`, and an optional block in `AGENTS.md` or `CLAUDE.md`). Later lanedeck versions keep `PROTOCOL.md` and the marked block current (an untouched old copy is refreshed by itself; a copy you edited is only replaced when you press "Update"). The full contract is in [docs/PROTOCOL.md](https://github.com/abdulselam-muhammed/lanedeck/blob/main/docs/PROTOCOL.md).

## Use with your AI

- **Claude Code**: install the plugin once, then run `/lanedeck:init` in a project.

  ```
  /plugin marketplace add abdulselam-muhammed/lanedeck
  /plugin install lanedeck@lanedeck
  ```

  To try it without installing: `claude --plugin-dir ./plugin`. Details in [plugin/README.md](https://github.com/abdulselam-muhammed/lanedeck/blob/main/plugin/README.md).
- **Any other AI** (Cursor, Codex, Gemini and so on): they cannot use the plugin. Open the project's setup task in the Inbox and press "Copy prompt (any AI)", then paste it into your AI. To make every session follow the protocol, press "Add lanedeck instructions to AGENTS.md / CLAUDE.md", which adds one marked block ([templates/AGENTS-block.md](https://github.com/abdulselam-muhammed/lanedeck/blob/main/templates/AGENTS-block.md)). Nothing is written into a project before you confirm.

## New session

When a main Claude Code session gets big, the "+ New session" button on its card on the Agents page starts the next one for you. It asks only for a name. Then it:

1. writes `.lanedeck/handoff.md` through a one-turn fork of the session, and scans it for secrets;
2. adds the lanedeck rules block to `CLAUDE.md` (or imports an existing `AGENTS.md` with `@AGENTS.md`);
3. starts the new session with its first message;
4. opens the session where the old one ran, and links the two.

It never commits or pushes; it tells the new session what is not saved yet.

![New session, finished: every step and the new session ready](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/new-session-ready.png)

What it needs:

- **The `claude` CLI, signed in with a Claude subscription.** Run `claude`, then `/login`. The header shows a warning while it is missing or signed out, and Settings → Session context shows its state.
- **Claude Desktop**, for sessions that run in Desktop (Windows, macOS). Without it, the new session is still created, and the dialog gives you `claude --resume <id>` to continue in a terminal. On Linux the new session always opens in a terminal.
- **The lanedeck plugin** (see below), for `/lanedeck:handoff` and the hook that reads the handoff when a session starts.

Opening in Desktop was tested on Windows. The macOS path (through `script`) has not been tried on a real Mac yet, and falls back to the `/resume` hint and the command to copy.

The old card then shows "Continued in <name>". Its menu opens the new session again, or says "Not continued (undo)" when you went back to the old one (the link is kept as history; nothing else changes).

**Archived and hidden sessions.** The Agents board leaves out the sessions you archived in Claude Desktop (lanedeck only reads Desktop's own session records; Settings → General turns this off and says whether the records were found). A card's "..." menu hides any other session from the board, and "Show archived (N)" shows them all again. A new session archived in Desktop shows as "Continued in <name> (archived)". `LANEDECK_DESKTOP_SESSIONS` (folders separated by the path delimiter, or `off`) replaces the places lanedeck looks for those records.

**Deleted and removed sessions.** Deleting a session in Claude Desktop removes its record but leaves the transcript, so lanedeck marks it "Deleted in Claude Desktop" and leaves it off the board like an archived one. It does this only when the records folder was found, the transcript is at least 2 minutes old, and the session had a record before, was opened in Desktop by lanedeck's New session, or its transcript says it ran in Desktop. The "Continued in" chip uses the same rule. "Remove from lanedeck" in a card's "..." menu stops showing a session for good; the transcript files stay on disk, and Settings → General → Removed sessions brings it back.

The header always shows the claude CLI: "CLI" with a green dot when signed in, a grey dot while unknown, and a red dot with a short title ("CLI: not signed in", "CLI: not installed") when New session cannot run. A click shows the state and "Check again".

## Security model

- **Local only by default.** The server binds `127.0.0.1`. Every request (pages, assets, API, SSE, WebSocket) passes one guard first: the `Host` must be loopback with the port or one of `server.allowedHosts`, and a foreign `Origin` or cross-site `/api` request is refused with 403.
- **Remote access needs a token.** A request that does not come straight from this machine (a tunnel host, a proxy header, a non-loopback client) must carry the `sd_access` cookie, got by opening the deck once with `?token=<token>`, or an `Authorization: Bearer` header. The cookie is HttpOnly and SameSite=Strict. With `allowedHosts` set and no token the deck refuses to start. Create and rotate the token in Settings. Put a login in front of any tunnel as the outer layer; a token holder can read everything the deck shows, except LD Code and agent logs, which answer only on this machine.
- **Settings and setup are local-only** and need a same-origin request plus a CSRF token.
- **Project folders are untrusted.** The protocol reader and the setup dialog never follow a symlink or junction, and nothing is written outside the real project path.
- **What never leaves the machine.** There is no telemetry and no cloud service. The deck talks to GitHub only through your own `gh` and `git` logins, within a configurable request budget, and to machines you list over your own SSH. Commit authors' pictures load from GitHub. If you connect a Telegram bot, it also talks to `api.telegram.org`; the chat with the AI runs your own Claude Code. The browser gets only the harmless part of the config; paths, hosts and tool locations stay on the server.

## Platform support

| Feature | Windows + WSL | Linux / macOS |
|---|---|---|
| Server, inbox, PR board, branch check, settings | yes | yes |
| Machine load: CPU / RAM / disk | yes (PowerShell sampler) | yes (Node `os` + `df`) |
| Per-process groups, kernel pools | yes | not yet |
| CI runners, this machine | yes (docker inside WSL) | yes with a native `docker` on `PATH` |
| CI runners, remote machines (ssh) | yes | yes |

A missing tool (`powershell.exe`, `wsl.exe`, `docker`, `ssh`) switches that one feature off with a message on the page; it never stops the server. Linux and macOS are covered by tests that force the platform (`LANEDECK_PLATFORM=linux`), not yet by real machines.

## Screenshots

| | |
|---|---|
| ![Machine overview, light](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/machine-overview-light.png) | ![Project overview](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/project-overview.png) |
| ![Work map](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/work-map.png) | ![Questions](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/questions.png) |
| ![Inbox task](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/inbox-task.png) | ![Merge board](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/pr-board.png) |
| ![Runners](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/runners.png) | ![Machine load](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/load.png) |
| ![Settings](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/settings.png) | ![Skills](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/skills.png) |
| ![Your work](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/your-work.png) | ![Your work, light](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/your-work-light.png) |
| ![Agents board](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/agents-board.png) | ![Agent log](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/agent-log.png) |
| ![Git graph](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/git-graph.png) | ![LD Code](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/ld-code.png) |
| ![Files map, 2D](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/files-map.png) | ![Files map, 3D](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/files-map-3d.png) |
| ![Issues](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/issues.png) | ![GitHub Projects board](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/projects.png) |
| ![Telegram](https://raw.githubusercontent.com/abdulselam-muhammed/lanedeck/main/docs/screenshots/telegram.png) |  |

## Roadmap

- `npx lanedeck` packaging
- Enabling a CI runner from a device card
- Real-machine testing on Linux and macOS, per-process load groups there
- More languages for the interface

## Contributing

Issues and pull requests are welcome. Before sending a change run `npm run typecheck`, `npm run lint`, `npm test` and `npm run check` (i18n and protocol checks). Every user-facing string goes through the dictionary in `server/i18n/areas/`, in English and Arabic. See [ARCHITECTURE.md](https://github.com/abdulselam-muhammed/lanedeck/blob/main/ARCHITECTURE.md) for how the code is laid out.

## License

MIT, see [LICENSE](https://github.com/abdulselam-muhammed/lanedeck/blob/main/LICENSE). Third-party notices: [THIRD_PARTY_NOTICES.md](https://github.com/abdulselam-muhammed/lanedeck/blob/main/THIRD_PARTY_NOTICES.md).
