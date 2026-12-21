"use client";
// "Open log": an agent's conversation as a live, terminal-style log in a modal inside lanedeck. Dark monospace surface, one line
// per line of the transcript (prompt, what it said, tool calls with their short lines and result marks, questions, the hand-back),
// streaming as the transcript grows (the same chunked read as the agent page). It sticks to the bottom unless you scrolled up
// ("Jump to latest"); Esc or the close button closes it; "Open full page" goes to the agent's page. Plain text only: nothing from
// the transcript is rendered as HTML.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { closeAgentLog, useAgentLog, type LogTarget } from "@/lib/agentLog";
import { foldSteps, lastN, logLines, type LogLine } from "@/lib/transcriptSteps.mjs";
import { useTranscript } from "@/components/agents/AgentLive";

const STEPS_AT_FIRST = 150;
const MORE = 150;
const KIND: Record<LogLine["kind"], string> = {
  prompt: "text-sky-300",
  say: "text-gray-100",
  tool: "text-gray-300",
  ok: "text-gray-400",
  err: "text-red-400",
  run: "text-amber-300",
  ask: "text-amber-300 font-semibold",
  plan: "text-violet-300",
  report: "text-emerald-300",
};
const MARK: Record<LogLine["kind"], string> = { prompt: "text-sky-400", say: "text-gray-500", tool: "text-gray-500", ok: "text-emerald-400", err: "text-red-400", run: "text-amber-400", ask: "text-amber-400", plan: "text-violet-400", report: "text-emerald-400" };

function Log({ target }: { target: LogTarget }) {
  const t = useT();
  const { steps, hasEarlier, ready, problem, loadEarlier } = useTranscript(target.id, true);
  const [limit, setLimit] = useState(STEPS_AT_FIRST);
  const [unseen, setUnseen] = useState(0);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<number | null>(null);
  const seen = useRef(0);

  const items = useMemo(() => foldSteps(steps), [steps]);
  const { shown, hidden } = useMemo(() => lastN(items, limit), [items, limit]);
  const answered = t("live.answered");
  const lines = useMemo(() => logLines(shown, { answered }), [shown, answered]);
  const lastKey = lines.length ? lines[lines.length - 1].key + ":" + lines.length : "";

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (anchor.current !== null) { el.scrollTop += el.scrollHeight - anchor.current; anchor.current = null; seen.current = items.length; return; }
    if (follow.current) { el.scrollTop = el.scrollHeight; setUnseen(0); }
    else if (items.length > seen.current && seen.current > 0) { const d = items.length - seen.current; setUnseen((u) => u + d); }
    seen.current = items.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastKey, ready]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (follow.current) setUnseen(0);
  };
  const jump = () => { const el = box.current; if (!el) return; follow.current = true; el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }); setUnseen(0); };
  const earlier = async () => {
    anchor.current = box.current?.scrollHeight ?? null;
    if (hidden > 0) { setLimit((l) => l + MORE); return; }
    setBusy(true);
    const ok = await loadEarlier();
    if (ok) setLimit((l) => l + MORE); else anchor.current = null;
    setBusy(false);
  };

  const status = problem === "local" ? t("live.localOnly") : problem === "gone" && !ready ? t("live.noTranscript") : problem === "net" && !ready ? t("live.unreachable") : !ready ? t("live.loading") : lines.length === 0 ? t("live.empty") : "";
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={onScroll} tabIndex={0} role="log" aria-label={t("live.log")} dir="ltr"
        className="h-full overflow-auto bg-[#0d1117] px-3 py-2 text-start font-mono text-[12.5px] leading-5 text-gray-100">
        {(hidden > 0 || hasEarlier) && (
          <button type="button" onClick={earlier} disabled={busy} className="mb-2 rounded border border-gray-600 px-2 py-0.5 text-[12px] text-gray-300 hover:bg-white/10 disabled:opacity-60">{busy ? t("live.loading") : t("live.loadEarlier")}</button>
        )}
        {status && <p role="status" className="text-gray-400">{status}</p>}
        {lines.map((l) => (
          <div key={l.key} className="flex gap-2">
            <span aria-hidden="true" className={`w-3 shrink-0 select-none text-center ${MARK[l.kind]}`}>{l.mark}</span>
            <span dir="auto" className={`min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] ${KIND[l.kind]}`}>{l.text}</span>
          </div>
        ))}
      </div>
      {unseen > 0 && (
        <button type="button" onClick={jump} className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-brand-500 px-3 py-1.5 text-theme-xs font-medium text-white shadow-theme-md">
          <Icon name="chevron-down" className="s14" />{t("live.jump")}
        </button>
      )}
    </div>
  );
}

/** The one log modal of the app (mounted by AgentsNotifier). Its own overlay: the shared Modal does not give a child a height to fill. */
export default function AgentLogModal() {
  const t = useT();
  const target = useAgentLog();
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeAgentLog(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [target]);
  if (!target) return null;
  return (
    <div className="fixed inset-0 z-99999 grid place-items-center p-2 sm:p-4">
      <div className="absolute inset-0 bg-gray-900/60 backdrop-blur-sm" onClick={closeAgentLog} aria-hidden="true" />
      <div role="dialog" aria-modal="true" aria-label={`${t("live.log")}: ${target.name}`} className="relative flex h-[min(86vh,760px)] w-full max-w-[960px] flex-col overflow-hidden rounded-xl border border-gray-700 bg-[#0d1117] shadow-theme-xl">
        <div className="flex shrink-0 items-center gap-2 border-b border-gray-700 bg-[#161b22] px-3 py-2">
          <Icon name="terminal" className="s14 shrink-0 text-gray-400" />
          <h2 dir="auto" title={target.name} className="min-w-0 flex-1 truncate text-theme-sm font-semibold text-gray-100">{target.name}</h2>
          <Link href={target.href} onClick={closeAgentLog} className="inline-flex shrink-0 items-center gap-1 text-theme-xs text-sky-300 hover:underline">
            {t("live.fullPage")}<Icon name="external" className="s14" />
          </Link>
          <button type="button" onClick={closeAgentLog} aria-label={t("board.dismiss")} autoFocus className="grid h-8 w-8 shrink-0 place-items-center rounded text-gray-300 hover:bg-white/10"><Icon name="x" className="s14" /></button>
        </div>
        <Log key={target.id} target={target} />
      </div>
    </div>
  );
}
