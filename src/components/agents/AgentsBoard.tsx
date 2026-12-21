"use client";
// The Agents board (on /agents): every agent as a card, grouped by project, with state chips (All, Needs you, Working, Waiting
// for prompt, Done) and a search box. A card's one action, "Open log", opens that agent's conversation as a live terminal-style log in a
// modal inside lanedeck (src/components/agents/AgentLogModal.tsx); the card title links to the agent's full page. No window is raised.
import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { MachineAgent } from "@/components/pages/AgentsPage";
import { agentHref } from "@/components/pages/AgentDetailPage";
import { RelTime } from "@/components/common/RelTime";
import { Empty } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { BOARD_STATES, boardState, span, workedMs, type BoardState } from "@/lib/board.mjs";
import { desktopNotifyChoice, notifySupported, setDesktopNotify } from "@/lib/agentFocus";
import { openAgentLog } from "@/lib/agentLog";

type Chip = "all" | BoardState;
const PILL: Record<BoardState, string> = { needs: "is-wait pulse", working: "is-run pulse", prompt: "is-idle", done: "is-done" };
const CHIP_ON: Record<Chip, string> = {
  all: "border-gray-400 dark:border-gray-500",
  needs: "border-warning-500",
  working: "border-brand-500",
  prompt: "border-gray-400 dark:border-gray-500",
  done: "border-success-500",
};

// The card title links without prefetch: a board of 50 cards would re-prefetch every agent page about twice a minute.
function Card({ a, state, now, label }: { a: MachineAgent; state: BoardState; now: number; label: string }) {
  const t = useT();
  const worked = span(workedMs(a, state, now));
  const time = state === "done" ? t("board.doneIn", { time: worked }) : state === "prompt" ? t("board.idleFor", { time: worked }) : t("board.workingFor", { time: worked });
  const detail = a.asking ? t("board.askedQuestion") : a.permissionTool && state === "needs" ? t("board.askedPermission", { tool: a.permissionTool }) : a.step;
  return (
    <li className="panel-smoke grid content-start gap-2 rounded-xl border border-line/70 bg-card p-3 shadow-theme-xs">
      <div className="flex items-start justify-between gap-2">
        <Link href={agentHref(a)} prefetch={false} dir="auto" title={a.name} className="min-w-0 break-words text-theme-sm font-semibold text-gray-800 hover:underline dark:text-white/90">{a.name}</Link>
        <span className={`st-pill shrink-0 ${PILL[state]}`}>{label}</span>
      </div>
      {detail && <p dir="auto" className={`line-clamp-2 text-theme-xs ${state === "needs" ? "font-medium text-warning-700 dark:text-warning-400" : "text-gray-500 dark:text-gray-400"}`}>{detail}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-theme-xs text-gray-500 dark:text-gray-400">
        <span className="tnum">{time}</span>
        <span className="flex items-center gap-1"><span>{t("board.lastSeen")}</span><RelTime at={a.lastAt} /></span>
        {a.branch && <span dir="ltr" title={a.branch} className="max-w-full truncate mono text-gray-600 dark:text-gray-300">{a.branch}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => openAgentLog({ id: a.id, name: a.name, href: agentHref(a) })} title={t("board.showTip")} aria-label={`${t("board.show")}: ${a.name}`}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-theme-xs font-medium text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-white/5">
          <Icon name="terminal" className="s14" />
          {t("board.show")}
        </button>
      </div>
    </li>
  );
}

export default function AgentsBoard({ agents, names, projects, project, setProject, windowLabel, loading, error, now }: {
  agents: MachineAgent[];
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
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const rows = useMemo(() => agents.map((a) => ({ a, s: boardState(a, now) })), [agents, now]);
  const counts = useMemo(() => {
    const c: Record<Chip, number> = { all: rows.length, needs: 0, working: 0, prompt: 0, done: 0 };
    for (const r of rows) c[r.s]++;
    return c;
  }, [rows]);
  const groups = useMemo(() => {
    const by = new Map<string, { a: MachineAgent; s: BoardState }[]>();
    for (const r of rows) {
      if (chip !== "all" && r.s !== chip) continue;
      const hay = [r.a.name, r.a.branch, r.a.step, r.a.project, names.get(r.a.project)].filter(Boolean).join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      (by.get(r.a.project) ?? by.set(r.a.project, []).get(r.a.project)!).push(r);
    }
    // Projects with something that needs you come first, then the most recently active.
    return [...by.entries()].sort(([, x], [, y]) => Number(y.some((r) => r.s === "needs")) - Number(x.some((r) => r.s === "needs")) || Math.max(...y.map((r) => r.a.lastAt)) - Math.max(...x.map((r) => r.a.lastAt)));
  }, [rows, chip, words, names]);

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
      </div>
      {(notify === "blocked" || notify === "unsupported") && <p role="status" className="text-theme-xs text-gray-500 dark:text-gray-400">{notifyText}</p>}
      {notify === "on" && <p className="sr-only" role="status">{notifyText}</p>}

      {loading ? (
        <Empty icon="loader">{error ? t("board.unreachable") : t("board.reading")}</Empty>
      ) : groups.length === 0 ? (
        <Empty icon="bot">{rows.length === 0 ? t("board.empty", { window: windowLabel }) : t("board.emptyFilter")}</Empty>
      ) : (
        groups.map(([id, list]) => (
          <section key={id} aria-label={names.get(id) ?? id} className="grid grid-cols-[minmax(0,1fr)] gap-2">
            <h3 className="flex items-center gap-2 text-theme-sm font-semibold text-gray-800 dark:text-white/90">
              {id !== "other" ? <Link href={`/p/${id}`} className="min-w-0 truncate hover:underline">{names.get(id) ?? id}</Link> : <span>other</span>}
              <span className="text-theme-xs font-normal text-gray-500 dark:text-gray-400">{list.length === 1 ? t("board.groupOne") : t("board.group", { n: list.length })}</span>
            </h3>
            <ul className="grid list-none grid-cols-[minmax(0,1fr)] gap-2 p-0 sm:grid-cols-2 xl:grid-cols-3">
              {list.map((r) => <Card key={r.a.id} a={r.a} state={r.s} now={now} label={t(`board.s.${r.s}`)} />)}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
