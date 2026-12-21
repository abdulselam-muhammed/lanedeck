// The bot commands lanedeck answers itself, without any AI (#95): /agents, /status, /prs (and the head of /questions, whose
// questions go out as the usual question messages with buttons, server/telegram/bot.mjs). Pure: the data comes from the same
// functions the lanedeck MCP tools use (server/mcp/tools.mjs), the text is Telegram HTML, every value escaped and clipped.
import { t } from "../i18n/index.mjs";
import { clip, escapeHtml } from "./logic.mjs";

const tx = (lang, key, vars) => t(lang, `telegram.msg.${key}`, vars);
const e = (s) => escapeHtml(s);
export const QUESTIONS_SHOWN = 5;
const AGENTS_SHOWN = 10;
const PRS_SHOWN = 15;

const head = (project) => `<b>${e(clip(project, 60))}</b>`;
const agentState = (lang, s) => (s ? t(lang, `pages.agent.state.${s}`) : "?");
const stageOf = (lang, s) => (s ? t(lang, `prs.stage.${s}`) : "?");

/** The first message of /questions: how many are open (the questions follow as their own messages), or that none is. */
export function questionsHead(project, data, lang) {
  const lines = [head(project)];
  lines.push(e(data.open.length ? tx(lang, "fastQuestions", { n: data.open.length }) : tx(lang, "fastQuestionsNone")));
  if (data.open.length > QUESTIONS_SHOWN) lines.push(e(tx(lang, "fastMore", { n: data.open.length - QUESTIONS_SHOWN })));
  if (data.answeredWaiting.length) lines.push(e(tx(lang, "fastAnsweredWaiting", { n: data.answeredWaiting.length })));
  return lines.join("\n");
}

/** /agents: the latest agents, one or two lines each. */
export function agentsText(project, agents, lang) {
  if (!agents.length) return `${head(project)}\n${e(tx(lang, "fastAgentsNone"))}`;
  const lines = agents.slice(0, AGENTS_SHOWN).map((a) => {
    const need = a.needsYou && a.state !== "done" && a.state !== "stopped" ? ` · ⚠ ${e(tx(lang, a.needsYou === "question" ? "fastNeedsAnswer" : "fastNeedsPermission"))}` : "";
    const branch = a.branch ? ` · <code>${e(clip(a.branch, 40))}</code>` : "";
    const step = a.lastStep && a.state !== "done" ? `\n   <i>${e(clip(a.lastStep, 100))}</i>` : "";
    return `${a.sub ? "↳" : "•"} ${e(clip(a.title, 70))} · ${e(agentState(lang, a.state))} · ${e(a.ranFor)}${branch}${need}${step}`;
  });
  if (agents.length > AGENTS_SHOWN) lines.push(e(tx(lang, "fastMore", { n: agents.length - AGENTS_SHOWN })));
  return `${head(project)} · ${e(tx(lang, "fastAgentsTitle"))}\n${lines.join("\n")}`;
}

/** /status: the counts. */
export function statusText(project, s, lang) {
  const lines = [head(project)];
  lines.push(e(tx(lang, "fastStatusQuestions", { n: s.questions, w: s.answeredWaiting })));
  lines.push(e(tx(lang, "fastStatusAgents", { n: s.running, y: s.needsYou })));
  lines.push(e(s.prs ? tx(lang, "fastStatusPrs", { n: s.prs.open, r: s.prs.ready, f: s.prs.ciFailed }) : tx(lang, "fastPrsLoading")));
  return lines.join("\n");
}

/** /prs: the open pull requests with their stage and CI. */
export function prsText(project, p, lang) {
  if (p.loading) return `${head(project)}\n${e(tx(lang, "fastPrsLoading"))}`;
  if (!p.rows.length) return `${head(project)}\n${e(tx(lang, "fastPrsNone"))}`;
  const lines = p.rows.slice(0, PRS_SHOWN).map((r) => {
    const ci = r.ci && (r.ci.pass || r.ci.fail || r.ci.running || r.ci.queued) ? ` · CI ✓${r.ci.pass} ✗${r.ci.fail}${r.ci.running + r.ci.queued ? ` ⏳${r.ci.running + r.ci.queued}` : ""}` : "";
    return `#${r.number} ${e(clip(r.title, 70))}\n   ${e(stageOf(lang, r.stage))}${r.draft ? ` · ${e(tx(lang, "fastDraft"))}` : ""}${ci}`;
  });
  if (p.rows.length > PRS_SHOWN) lines.push(e(tx(lang, "fastMore", { n: p.rows.length - PRS_SHOWN })));
  return `${head(project)} · ${e(tx(lang, "fastPrsTitle", { n: p.rows.length }))}\n${lines.join("\n")}`;
}

/** The bot's command menu for setMyCommands: [{ command, description }]. */
export const menuOf = (names, lang) => names.map((c) => ({ command: c, description: clip(tx(lang, `cmd.${c}`), 200) }));
