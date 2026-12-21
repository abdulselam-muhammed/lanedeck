// The bot agent of a project (#95): ONE persistent Claude Code session per project, owned by lanedeck, that answers the paired
// Telegram chat from lanedeck's data about that project (questions, agents, the map, the inbox, PRs, CI, issues) and hands work
// to the project's own sessions (send_to_session). It never sees code or files:
//   * cwd = an EMPTY private folder <config folder>/telegram/agent/<project id>/ (no repo, no CLAUDE.md of a project);
//   * `--tools ""` (no built-in tool at all: no Bash, Read, Write, Edit, Glob, Grep, WebFetch...), and `--disallowedTools` names
//     them again in case a CLI ignores the empty list;
//   * `--strict-mcp-config --mcp-config <file>`: only the lanedeck MCP server (server/mcp/lanedeck-mcp.mjs), from a per-run file
//     (0600, in a private temp folder, deleted after the run) that carries a run token bound to this ONE project;
//   * `--allowedTools` = exactly the lanedeck tools (mcp__lanedeck__<tool>), so they run without a prompt;
//     `--permission-prompts none`: anything else that would ask is refused. No bypass flag, ever.
// Checked against Claude Code 2.1.x (`claude --help`, and a real run): `--tools ""` leaves only the MCP tools in the session's
// tool list, a pre-allowed MCP tool runs under `--permission-prompts none` with no prompt and no denial, a tool of the same
// server that is not in --allowedTools is denied, and `--session-id <uuid>` + a later `--resume <uuid>` keep one session.
// The session id is created here (`--session-id`, a new UUID) and kept in telegram-state.json; /new forgets it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { MCP_SERVER, allowedToolNames } from "../mcp/defs.mjs";
import { isSessionId } from "./chat-logic.mjs";

/** The entry of the MCP server the CLI starts. */
export const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "lanedeck-mcp.mjs");
/** Built-in tools refused by name as well (the empty --tools list already removes them). */
export const BUILTIN_DENY = ["Bash", "PowerShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "Skill"];
const PROJECT_ID = /^[\w-]{1,40}$/;

/** The instructions appended to Claude Code's system prompt for the bot agent of a project. */
export function systemPrompt(project, lang) {
  const language = lang === "ar" ? "Arabic" : "English";
  return [
    `You are the lanedeck assistant for the project "${String(project).replace(/["\r\n]/g, " ").slice(0, 80)}". The owner talks to you from Telegram, on a phone.`,
    "Answer only from the lanedeck tools (questions, answer, agents, agent_log, map, inbox, prs, ci, issues, send_to_session). They are all about this one project; there is no other project you can reach.",
    "You cannot see code or files and you have no shell. For anything about the code (reading it, changing it, running something), pass the request to a work session with send_to_session and relay its answer.",
    "Answer a question with the answer tool only when the owner clearly gave the answer; never guess an answer for them.",
    `Reply in ${language} unless the owner writes in another language; then use theirs. Be brief: short lines, no tables, no long lists, plain text (Telegram).`,
  ].join("\n");
}

/** The CLI arguments of a bot-agent run. `prompts`: false for an older CLI without --permission-prompts. */
export function agentArgs({ sid, isNew, mcpConfig, prompt, prompts = true }) {
  return [
    "-p", isNew ? "--session-id" : "--resume", sid,
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    ...(prompts ? ["--permission-prompts", "none"] : []),
    "--strict-mcp-config", "--mcp-config", mcpConfig,
    "--tools", "",
    "--allowedTools", allowedToolNames().join(","),
    "--disallowedTools", BUILTIN_DENY.join(","),
    "--append-system-prompt", prompt,
  ];
}

/**
 * @param {object} o
 * @param {string} o.configDir                       the folder of the lanedeck config file
 * @param {{ issue: Function, revoke: Function }} o.tokens   the run tokens (server/mcp/tokens.mjs)
 * @param {string|(() => string)} o.mcpUrl           where the MCP server calls lanedeck (loopback)
 * @param {(pid: string) => object} o.ps             the project's state in telegram-state.json
 * @param {() => void} o.save
 */
export function createBotAgent({ configDir, tokens, mcpUrl, ps, save, node = process.execPath, script = MCP_SCRIPT, tmpRoot = os.tmpdir() }) {
  const st = (pid) => { const s = ps(pid); s.chat ??= {}; return s.chat; };
  /** The empty private folder the agent runs in (created, 0700). */
  function folder(pid) {
    if (!PROJECT_ID.test(String(pid))) throw new Error("bad project id");
    const dir = path.join(configDir, "telegram", "agent", pid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  /** The stored session of a project's bot agent, or null. */
  const session = (pid) => (isSessionId(st(pid).agentSession) ? st(pid).agentSession : null);

  /**
   * Everything one run needs: { sid, isNew, cwd, mcpConfig, argsOf(prompts), env, cleanup() }. The token and the config file
   * live until cleanup() (called when the run ends) or until the token's own expiry.
   */
  function prepare(pid, { runId, timeoutMs, project, lang }) {
    const cwd = folder(pid);
    const stored = session(pid);
    const sid = stored ?? crypto.randomUUID();
    const token = tokens.issue(pid, { runId, ttlMs: timeoutMs + 120e3 });
    let dir = null;
    try {
      dir = fs.mkdtempSync(path.join(tmpRoot, "lanedeck-mcp-"));
      try { fs.chmodSync(dir, 0o700); } catch { /* Windows: the user's temp folder is already private */ }
      const mcpConfig = path.join(dir, "mcp.json");
      const url = typeof mcpUrl === "function" ? mcpUrl() : mcpUrl;
      const cfg = { mcpServers: { [MCP_SERVER]: { type: "stdio", command: node, args: [script], env: { LANEDECK_MCP_URL: url, LANEDECK_MCP_TOKEN: token } } } };
      fs.writeFileSync(mcpConfig, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
      const prompt = systemPrompt(project, lang);
      let cleaned = false;
      return {
        sid, isNew: !stored, cwd, mcpConfig,
        argsOf: (prompts = true) => agentArgs({ sid, isNew: !stored, mcpConfig, prompt, prompts }),
        // a long send_to_session must not be cut by the CLI's own MCP tool timeout
        env: { ...process.env, MCP_TOOL_TIMEOUT: String(timeoutMs + 60e3) },
        cleanup() { if (cleaned) return; cleaned = true; tokens.revoke(token); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } },
      };
    } catch (e) {
      tokens.revoke(token);
      if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
      throw e;
    }
  }
  /** The CLI started (or resumed) this session: keep it for the next message. */
  function remember(pid, sid) { if (isSessionId(sid) && st(pid).agentSession !== sid) { st(pid).agentSession = sid; save(); } }
  /** /new and the page's "Reset assistant": the next message starts a new session. */
  function reset(pid) { const had = !!session(pid); delete st(pid).agentSession; save(); return had; }

  return { prepare, remember, reset, session, folder };
}
