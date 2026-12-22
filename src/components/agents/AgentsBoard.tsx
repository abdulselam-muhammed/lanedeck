"use client";
// The Agents board (on /agents): every agent grouped by project, with state chips (All, Needs you, Working, Waiting for
// prompt, Done) and a search box. Inside a project each main Claude Code session is a family: the session card on top, full
// width, with the size of its context (ContextGauge) and a "New session" button (src/components/agents/NewSessionDialog.tsx),
// and the subagents it started below it as an org chart drawn from the card (stem, bus, a drop to each circle node; a
// subagent's own subagents hang under it the same way; a phone shows the tree vertically). A node opens that agent's conversation
// as a live terminal-style log in a modal inside lanedeck (src/components/agents/AgentLogModal.tsx); the modal links to the
// agent's full page. Every subagent is drawn in a family: one whose session transcript is gone hangs under an "Older session"
// card made from its subagents (from the server), and the ones whose session is not listed at all (hidden, or unknown) under
// one "Unknown session" card per project. Those placeholder cards have no gauge.
// The grouping, filtering and order are pure (boardFamilies in src/lib/board.mjs). No window is raised.
import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { MachineAgent } from "@/components/pages/AgentsPage";
import { agentHref } from "@/components/pages/AgentDetailPage";
import { RelTime } from "@/components/common/RelTime";
import { Empty } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { BOARD_STATES, FAMILY_LIMIT, ROW_CAP, boardFamilies, boardState, familyTree, span, treeRows, treeSize, workedMs, type BoardFamily, type BoardState, type TreeNode } from "@/lib/board.mjs";
import { desktopNotifyChoice, notifySupported, setDesktopNotify } from "@/lib/agentFocus";
import { openAgentLog } from "@/lib/agentLog";
import { ContextGauge } from "@/components/agents/ContextGauge";
import { NewSessionButton } from "@/components/agents/NewSessionDialog";
import { SessionBadge, SessionMenu, ShowArchivedToggle, useSessionMark } from "@/components/agents/SessionHide";

type Chip = "all" | BoardState;
const PILL: Record<BoardState, string> = { needs: "is-wait pulse", working: "is-run pulse", prompt: "is-idle", done: "is-done" };
const DOT: Record<BoardState, string> = { needs: "is-wait", working: "is-run pulse", prompt: "is-idle", done: "is-done" };
const CHIP_ON: Record<Chip, string> = {
  all: "border-gray-400 dark:border-gray-500",
  needs: "border-warning-500",
  working: "border-brand-500",
  prompt: "border-gray-400 dark:border-gray-500",
  done: "border-success-500",
};

/** What a subagent is doing in words: done in / idle, ran / working for, and why it needs you. */
function useAgentWords(a: MachineAgent, state: BoardState, now: number) {
  const t = useT();
  const worked = span(workedMs(a, state, now));
  const time = state === "done" ? t("board.doneIn", { time: worked }) : state === "prompt" ? t("board.idleFor", { time: worked }) : t("board.workingFor", { time: worked });
  const detail = a.asking ? t("board.askedQuestion") : a.permissionTool && state === "needs" ? t("board.askedPermission", { tool: a.permissionTool }) : a.step;
  return { worked, time, detail };
}

/** A subagent in the org chart: a circle whose ring shows the state (working pulses, needs you is amber with a "!",
 *  done is green, waiting is gray), its short title and how long it ran under it; one that needs you also says why.
 *  The whole node opens its live log (the same as a card's "Open log"). */
function OrgNode({ a, state, now, label, branches }: { a: MachineAgent; state: BoardState; now: number; label: string; branches: boolean }) {
  const t = useT();
  const { worked, time, detail } = useAgentWords(a, state, now);
  const needs = state === "needs";
  return (
    <button type="button" onClick={() => openAgentLog({ id: a.id, name: a.name, href: agentHref(a) })}
      title={[a.name, `${label} · ${time}`, needs ? detail : null, a.branch].filter(Boolean).join("\n")}
      aria-label={`${t("board.show")}: ${a.name} (${label}${needs && detail ? `: ${detail}` : ""})`}
      className={`org-node ${branches ? "has-kids" : ""}`}>
      <span className={`org-dot ${DOT[state]}`} aria-hidden="true">
        <Icon name={state === "done" ? "check" : "bot"} className="s14" />
        {needs && <span className="org-badge">!</span>}
      </span>
      <span className="org-text">
        <span dir="auto" className="org-title">{a.name}</span>
        <span className={`org-time tnum ${needs ? "is-needs" : ""}`}>{worked}</span>
        {needs && detail && <span dir="auto" className="org-why">{detail}</span>}
      </span>
    </button>
  );
}

type More = { more: number; kids: never[] };
type OrgItem = TreeNode<MachineAgent> | More;

/** One level of the org chart: a stem from the node above, then rows of children, one bus a row (an extra row hangs off
 *  a side trunk). Children with children of their own nest the same way. `more` adds the "+N more" node at the end. */
function OrgKids({ nodes, now, label, more }: { nodes: OrgItem[]; now: number; label?: string; more?: React.ReactNode }) {
  const t = useT();
  const rows = treeRows(nodes, ROW_CAP);
  return (
    <div className={`org-kids ${rows.length > 1 ? "is-multi" : ""}`} aria-label={label} role={label ? "group" : undefined}
      style={{ "--rw": Math.max(...rows.map((r) => r.width)) } as React.CSSProperties}>
      {rows.map((r, i) => (
        <ul key={i} className="org-row">
          {r.items.map(({ n, w }) => (
            <li key={"more" in n ? "+more" : n.a.id} className="org-item" style={{ "--w": w } as React.CSSProperties}>
              {"more" in n ? more : (
                <>
                  <OrgNode a={n.a} state={n.s} now={now} label={t(`board.s.${n.s}`)} branches={n.kids.length > 0} />
                  {n.kids.length > 0 && <OrgKids nodes={n.kids} now={now} />}
                </>
              )}
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

/** A main session and the subagents it started: the session card, full width, then its subagents as an org chart under
 *  it (a phone shows the same tree vertically). Past FAMILY_LIMIT top-level nodes the rest folds into "+N more". */
function Family({ f, now }: { f: BoardFamily<MachineAgent>; now: number }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const a = f.a;
  const tree = useMemo(() => familyTree(f.kids), [f.kids]);
  const shown = open || tree.length <= FAMILY_LIMIT ? tree : tree.slice(0, FAMILY_LIMIT);
  const folded = treeSize(tree.slice(shown.length));
  const needs = f.kids.filter((k) => k.s === "needs").length;
  const n = f.kids.length;
  const muted = useSessionMark(a.id) ? "opacity-75" : ""; // archived in Desktop or hidden here, shown by "Show archived"
  const count = f.total === 0 ? t("board.noSubagents") : n < f.total ? t("board.groupOf", { n, total: f.total }) : f.total === 1 ? t("board.groupOne") : t("board.group", { n: f.total });
  const moreNode = tree.length > FAMILY_LIMIT ? (
    <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="org-node">
      <span className="org-dot is-more" aria-hidden="true">{open ? "−" : `+${folded}`}</span>
      <span className="org-text"><span className="org-title">{open ? t("board.fewer") : t("board.more", { n: folded })}</span></span>
    </button>
  ) : null;
  const items: OrgItem[] = moreNode ? [...shown, { more: folded, kids: [] }] : shown;
  // a placeholder session (made from its subagents) has no state, gauge or model of its own; only an older one keeps its id
  const ph = a.placeholder;
  const title = ph === "older" ? t("board.olderSession") : ph === "unknown" ? t("board.unknownSession") : a.name;
  return (
    <li className={`grid grid-cols-[minmax(0,1fr)] ${muted}`}>
      <div className={`fam-card panel-smoke relative flex flex-col gap-3 rounded-xl border border-line/70 bg-card p-3 pe-10 shadow-theme-xs sm:flex-row sm:items-center sm:justify-between sm:p-4 sm:pe-11 ${n ? "has-kids" : ""}`}>
        <span className="absolute end-1 top-1 sm:end-1.5 sm:top-1.5"><SessionMenu sid={a.id} name={a.name} /></span>
        <div className="grid min-w-0 gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0 rounded-md bg-strip px-1.5 text-[11px] font-medium text-gray-600 dark:text-gray-300">{t("ctx.session")}</span>
            <span dir="auto" title={title} className="min-w-0 break-words text-theme-sm font-semibold text-gray-800 dark:text-white/90">{title}</span>
            {ph === "older" && <span dir="ltr" title={a.id} className="mono text-[11px] text-gray-400 dark:text-gray-500">{a.name}</span>}
            {!ph && <span className={`st-pill shrink-0 ${PILL[f.s]}`}>{t(`board.s.${f.s}`)}</span>}
          </div>
          {ph && <p className="text-theme-xs text-gray-500 dark:text-gray-400">{t(ph === "older" ? "board.olderNote" : "board.unknownNote")}</p>}
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-theme-xs text-gray-500 dark:text-gray-400">
            {a.model && <span dir="ltr" className="max-w-full truncate mono text-gray-600 dark:text-gray-300">{a.model}</span>}
            <span className="flex items-center gap-1"><span>{t("board.lastSeen")}</span><RelTime at={a.lastAt} /></span>
            <span>{count}</span>
            {needs > 0 && <span className="font-medium text-warning-700 dark:text-warning-400">{t("board.s.needs")}: <span className="tnum">{needs}</span></span>}
            <SessionBadge sid={a.id} />
          </div>
        </div>
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 sm:justify-end sm:gap-3">
          {a.context && !ph ? <ContextGauge c={a.context} /> : <span />}
          {ph !== "unknown" && <NewSessionButton pid={a.project} sid={a.id} name={title} />}
        </div>
      </div>
      {n > 0 && (
        <div className="org-scroll custom-scrollbar">
          <OrgKids nodes={items} now={now} label={t("board.subagentsOf", { name: title })} more={moreNode} />
        </div>
      )}
    </li>
  );
}

export default function AgentsBoard({ agents, sessions = [], names, projects, project, setProject, windowLabel, loading, error, now }: {
  agents: MachineAgent[];
  sessions?: MachineAgent[];
  names: Map<string, string>;
  projects: [string, string][];
  project: string;
  setProject: (p: string) => void;
  windowLabel: string;
  loading: boolean;
  error: boolean;
  now: number;
}) {
  const t = useT();
  const [chip, setChip] = useState<Chip>("all");
  const [text, setText] = useState("");
  // "" until mounted: Notification support and the stored choice are browser-only, so reading them during render made the
  // first client render differ from the server HTML (hydration error #418). The effect below fills them in.
  const [notify, setNotify] = useState<"" | "on" | "off" | "blocked" | "unsupported">("");
  useEffect(() => setNotify(!notifySupported() ? "unsupported" : desktopNotifyChoice() && Notification.permission === "granted" ? "on" : "off"), []);
  const query = text.trim().toLowerCase();

  // the chips count subagents only (a main session is not an agent you wait for)
  const counts = useMemo(() => {
    const c: Record<Chip, number> = { all: agents.length, needs: 0, working: 0, prompt: 0, done: 0 };
    for (const a of agents) c[boardState(a, now)]++;
    return c;
  }, [agents, now]);
  const groups = useMemo(() => {
    const words = query.split(/\s+/).filter(Boolean);
    const match = (a: MachineAgent) => {
      const hay = [a.name, a.branch, a.step, a.model, a.project, names.get(a.project)].filter(Boolean).join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    };
    return boardFamilies(sessions, agents, { now, chip, match });
  }, [sessions, agents, now, chip, query, names]);

  const toggleNotify = async () => setNotify(await setDesktopNotify(notify !== "on"));
  const chips: Chip[] = ["all", ...BOARD_STATES];
  const notifyText = notify === "blocked" ? t("board.notify.blocked") : notify === "unsupported" ? t("board.notify.unsupported") : t(notify === "on" ? "board.notify.on" : "board.notify.off");

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label={t("board.filter")} className="no-scrollbar flex max-w-full gap-1.5 overflow-x-auto pb-0.5">
          {chips.map((c) => (
            <button key={c} type="button" onClick={() => setChip(c)} aria-pressed={chip === c} title={c === "all" ? undefined : t(`board.stateTip.${c}`)}
              className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-theme-xs font-medium transition ${chip === c ? `${CHIP_ON[c]} seg-on text-gray-900 dark:text-white` : "border-line text-gray-600 hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-white/5"}`}>
              {t(`board.s.${c}`)}
              <span className={`tnum rounded-full px-1.5 text-[11px] ${c === "needs" && counts.needs ? "bg-warning-500 text-white" : "bg-strip text-gray-600 dark:text-gray-300"}`}>{counts[c]}</span>
            </button>
          ))}
        </div>
        <label className="relative block min-w-0 grow sm:grow-0">
          <span className="sr-only">{t("board.searchLabel")}</span>
          <Icon name="search" className="s14 pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={t("board.search")}
            className="dt-search h-9 w-full rounded-lg border border-line bg-transparent ps-9 pe-3 text-theme-sm text-gray-800 outline-none placeholder:text-gray-400 focus:border-gray-400 sm:w-[260px] dark:text-white/90" />
        </label>
        <div role="group" aria-label={t("pages.agents.project")} className="no-scrollbar flex max-w-full gap-1 overflow-x-auto rounded-lg bg-strip p-1">
          {projects.map(([id, label]) => (
            <button key={id} type="button" onClick={() => setProject(id)} aria-pressed={project === id}
              className={`shrink-0 rounded-md px-3 py-1 text-theme-xs font-medium transition ${project === id ? "seg-on text-gray-900 dark:text-white" : "text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-white"}`}>{label}</button>
          ))}
        </div>
        <button type="button" onClick={toggleNotify} disabled={notify === "unsupported"} aria-pressed={notify === "on"} title={t("board.notify.tip")}
          className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-theme-xs font-medium disabled:opacity-50 ${notify === "on" ? "border-brand-500 text-brand-700 dark:text-brand-300" : "border-line text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-white/5"}`}>
          <Icon name="bell" className="s14" />
          {t("board.notify.label")}
        </button>
        <ShowArchivedToggle />
      </div>
      {(notify === "blocked" || notify === "unsupported") && <p role="status" className="text-theme-xs text-gray-500 dark:text-gray-400">{notifyText}</p>}
      {notify === "on" && <p className="sr-only" role="status">{notifyText}</p>}

      {loading ? (
        <Empty icon="loader">{error ? t("board.unreachable") : t("board.reading")}</Empty>
      ) : groups.length === 0 ? (
        <Empty icon="bot">{agents.length + sessions.length === 0 ? t("board.empty", { window: windowLabel }) : t("board.emptyFilter")}</Empty>
      ) : (
        groups.map((g) => {
          const id = g.project;
          const n = g.families.reduce((s, f) => s + f.kids.length, 0);
          return (
            <section key={id} aria-label={names.get(id) ?? id} className="grid grid-cols-[minmax(0,1fr)] gap-3">
              <h3 className="flex items-center gap-2 text-theme-sm font-semibold text-gray-800 dark:text-white/90">
                {id !== "other" ? <Link href={`/p/${id}`} className="min-w-0 truncate hover:underline">{names.get(id) ?? id}</Link> : <span>other</span>}
                {n > 0 && <span className="text-theme-xs font-normal text-gray-500 dark:text-gray-400">{n === 1 ? t("board.groupOne") : t("board.group", { n })}</span>}
              </h3>
              {g.families.length > 0 && (
                <ul className="grid list-none grid-cols-[minmax(0,1fr)] gap-4 p-0">
                  {g.families.map((f) => <Family key={f.a.id} f={f} now={now} />)}
                </ul>
              )}
            </section>
          );
        })
      )}
    </div>
  );
}
