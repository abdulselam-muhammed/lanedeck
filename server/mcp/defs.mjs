// The lanedeck MCP tools (#95): their names, descriptions and input schemas, in ONE place. The stdio server
// (server/mcp/lanedeck-mcp.mjs) lists them to the Claude CLI, the bot agent (server/telegram/botagent.mjs) pre-allows exactly
// these names, and server/mcp/tools.mjs implements them. No tool takes a project: the project is fixed by the run's token.
export const MCP_SERVER = "lanedeck";

const obj = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const FILE = { type: "string", description: "The inbox file name, e.g. 03-login.md", maxLength: 124 };

/** [{ name, description, inputSchema }] */
export const TOOLS = [
  { name: "questions", description: "Open questions of this project waiting for the owner (with their options, the suggested option, file and id), and answered questions the agents have not picked up yet.", inputSchema: obj() },
  {
    name: "answer", description: "Answer an OPEN question (writes the **Answer:** line into its inbox file). Use the file and id from the questions tool. Refused when the question is already answered or no longer exists.",
    inputSchema: obj({ file: FILE, id: { type: "string", description: "The question id, e.g. Q1", maxLength: 12 }, answer: { type: "string", description: "An option letter (e.g. B) or a short free answer", minLength: 1, maxLength: 1000 } }, ["file", "id", "answer"]),
  },
  { name: "agents", description: "Recent agents (subagents) of this project: title, state (run, wait, idle, done, stopped), whether one needs the owner, how long it ran, branch and its last step.", inputSchema: obj({ limit: { type: "integer", minimum: 1, maximum: 40, description: "How many (default 15)" } }) },
  {
    name: "agent_log", description: "The last steps of one agent of this project (what it said and which tools it used, as short summaries; never file contents or commands). Use an id from the agents tool.",
    inputSchema: obj({ agent_id: { type: "string", maxLength: 80 }, steps: { type: "integer", minimum: 1, maximum: 60, description: "How many steps (default 20)" } }, ["agent_id"]),
  },
  { name: "map", description: "The project's work map: call-outs, stages and their steps with their states (done, now, you, wait, next, later, deferred, blocked).", inputSchema: obj() },
  { name: "inbox", description: "Without a file: the list of the project's inbox files (.lanedeck/inbox). With a file: that one file's text (capped).", inputSchema: obj({ file: FILE }) },
  { name: "prs", description: "The project's open pull requests from lanedeck's merge board: number, title, author, stage (ready, ci-failed, ci-running, review, changes, conflict...) and CI counts.", inputSchema: obj() },
  { name: "ci", description: "CI of the project's repository: the check results of each open pull request and the latest workflow jobs lanedeck has seen.", inputSchema: obj({ limit: { type: "integer", minimum: 1, maximum: 50, description: "How many jobs (default 20)" } }) },
  { name: "issues", description: "Issues of the project's GitHub repository, newest first (open by default), with an optional free-text search.", inputSchema: obj({ search: { type: "string", maxLength: 100 }, state: { type: "string", enum: ["open", "closed", "all"] } }) },
  {
    name: "send_to_session", description: "Pass a message to one of the project's Claude Code work sessions (they can see and change the code) and get its final answer. Without session_id: the newest session that is waiting for a message. A busy session gets the message queued. Use it for anything that needs the code.",
    inputSchema: obj({ message: { type: "string", minLength: 1, maxLength: 4000 }, session_id: { type: "string", description: "A session id (UUID), optional", maxLength: 36 } }, ["message"]),
  },
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);
/** The names the Claude CLI gives these tools (mcp__<server>__<tool>): the ONLY tools the bot agent is allowed to use. */
export const allowedToolNames = () => TOOL_NAMES.map((n) => `mcp__${MCP_SERVER}__${n}`);
