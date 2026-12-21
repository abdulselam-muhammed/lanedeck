"use client";
// An agent's LIVE VIEW inside lanedeck (the main column of the agent page): its header (title, state, project, branch, how long,
// model), the original prompt, questions that wait for you, the latest output, the hand-back report, and the timeline of steps
// (what it said, its tool calls with their short lines). It reads the last chunk through GET /api/agents/:id/transcript, then
// gets only what was appended, pushed on the tab's live channel (a poll only while that is down), and sticks to the newest step unless
// you scrolled up ("Jump to latest"). Only the last STEPS_AT_FIRST steps are drawn, with "Load earlier".
// Transcript text is never rendered as HTML: steps are plain text; only the plan and the report go through the safe markdown renderer
// (it escapes everything first, and a link may only point to http(s)).
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { Agent } from "@/lib/inbox/model";
import { Icon } from "@/components/inbox/IconSprite";
import { actIcon, actName } from "@/components/inbox/LivePanel";
import { useT } from "@/context/ConfigContext";
import { boardState, span, workedMs, type BoardState } from "@/lib/board.mjs";
import { md } from "@/lib/inbox/markdown";
import { safeHtml } from "@/lib/issues/render.mjs";
import { followTranscript, isConnected } from "@/lib/live/machine";
import { foldSteps, groupItems, handbackOf, lastN, latestText, mergeSteps, openQuestions, promptOf, type Block, type Item, type Step } from "@/lib/transcriptSteps.mjs";

const STEPS_AT_FIRST = 80;
const MORE = 80;
const TOOLS_SHOWN = 8;
const FAST_MS = 2500;
const SLOW_MS = 10000;
const PILL: Record<BoardState, string> = { needs: "is-wait pulse", working: "is-run pulse", prompt: "is-idle", done: "is-done" };

type Chunk = { from: number; to: number; size: number; steps: Step[] };
type Problem = null | "local" | "gone" | "net";

/**
 * The transcript of an agent: the last chunk (GET), then the appended rows PUSHED on the tab's live channel (topic tr:<id>,
 * src/lib/live/machine.ts: the server follows the file only while a view is open). Only while that channel is down does it
 * poll `?after=` itself. `fast`: the agent is working (a quicker fallback poll).
 */
export function useTranscript(id: string, fast: boolean) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [from, setFrom] = useState(0);
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<Problem>(null);
  const cur = useRef({ to: -1, fast });
  cur.current.fast = fast;

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unfollow: (() => void) | null = null;
    let behind = false; // the last read stopped before the end of the file: read on
    setSteps([]); setFrom(0); setReady(false); setProblem(null);
    cur.current.to = -1;
    const get = async (qs: string): Promise<Chunk | "local" | "gone" | "net"> => {
      try {
        const r = await fetch(`/api/agents/${encodeURIComponent(id)}/transcript${qs}`, { cache: "no-store" });
        if (r.status === 403) return "local";
        if (r.status === 404) return "gone";
        return r.ok ? ((await r.json()) as Chunk) : "net";
      } catch { return "net"; }
    };
    /** A chunk after what is held (pushed or polled); false when the file was rewritten (read it again from the end). */
    const append = (r: Chunk) => {
      if (r.size < cur.current.to) return false;
      if (r.to > cur.current.to) { cur.current.to = r.to; if (r.steps.length) setSteps((s) => mergeSteps(s, r.steps)); }
      return true;
    };
    const restart = () => { unfollow?.(); unfollow = null; cur.current.to = -1; setSteps([]); clearTimeout(timer); void tick(); };
    const tick = async (): Promise<void> => {
      if (stop) return;
      let more = false;
      const first = cur.current.to < 0;
      // after the first read the channel brings what is appended; poll only while it is down (or to catch up a long tail)
      if (!document.hidden && (first || behind || !isConnected())) {
        const r = await get(first ? "" : `?after=${cur.current.to}`);
        if (stop) return;
        if (typeof r === "string") setProblem(r);
        else {
          setProblem(null);
          if (first) { cur.current.to = r.to; setFrom(r.from); setSteps(r.steps); setReady(true); }
          else if (!append(r)) return restart();
          more = r.to < r.size;
          if (!unfollow && !more) {
            unfollow = followTranscript(id, cur.current.to, (c) => {
              if (stop) return;
              if ("reset" in c || !append(c)) restart();
            });
          }
        }
      }
      behind = more;
      if (!stop) timer = setTimeout(tick, more ? 50 : cur.current.fast && !isConnected() ? FAST_MS : SLOW_MS);
    };
    void tick();
    const onVis = () => { if (!document.hidden && !isConnected()) { clearTimeout(timer); void tick(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearTimeout(timer); unfollow?.(); document.removeEventListener("visibilitychange", onVis); };
  }, [id]);

  /** The chunk before what is held ("Load earlier" once every held step is drawn). Resolves false when there is nothing earlier. */
  const loadEarlier = useCallback(async (): Promise<boolean> => {
    if (from <= 0) return false;
    try {
      const r = await fetch(`/api/agents/${encodeURIComponent(id)}/transcript?before=${from}`, { cache: "no-store" });
      if (!r.ok) return false;
      const c = (await r.json()) as Chunk;
      setFrom(c.from);
      setSteps((s) => mergeSteps(s, c.steps));
      return true;
    } catch { return false; }
  }, [id, from]);
  return { steps, hasEarlier: from > 0, ready, problem, loadEarlier };
}

const clock = (at: number | null) => (at ? new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "");

/** Safe markdown: md() escapes everything first and writes only its own tags; a link may only point to http(s). */
function Md({ text }: { text: string }) {
  const html = useMemo(() => safeHtml(md(text)), [text]);
  return <div className="md-doc min-w-0 text-theme-sm" dir="auto" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Plain({ text, className = "" }: { text: string; className?: string }) {
  return <p dir="auto" className={`whitespace-pre-wrap text-theme-sm leading-6 text-gray-800 [overflow-wrap:anywhere] dark:text-gray-200 ${className}`}>{text}</p>;
}

function Section({ title, icon, children, tone = "" }: { title: string; icon: string; children: React.ReactNode; tone?: string }) {
  return (
    <section className={`grid min-w-0 gap-2 rounded-xl border p-3 ${tone || "border-line/70 bg-card"}`}>
      <h3 className="flex items-center gap-2 text-[11px] font-semibold tracking-wider text-gray-500 uppercase dark:text-gray-400"><Icon name={icon} className="s14" />{title}</h3>
      {children}
    </section>
  );
}

function Prompt({ text }: { text: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const long = text.length > 420 || text.split("\n").length > 7;
  return (
    <Section title={t("live.prompt")} icon="message">
      <div className={long && !open ? "max-h-36 overflow-hidden [mask-image:linear-gradient(to_bottom,#000_60%,transparent)]" : ""}><Plain text={text} /></div>
      {long && <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="justify-self-start text-theme-xs font-medium text-brand-600 hover:underline dark:text-brand-400">{t(open ? "live.showLess" : "live.showAll")}</button>}
    </Section>
  );
}

function Question({ q }: { q: Item }) {
  const t = useT();
  if (q.k === "plan") return <div className="grid gap-1"><b className="text-theme-xs text-gray-800 dark:text-white/90">{t("live.planApproval")}</b><Md text={q.text || ""} /></div>;
  return (
    <div className="grid gap-2">
      {(q.questions ?? []).map((x, i) => (
        <div key={i} className="grid gap-1">
          {x.header && <b className="text-theme-xs text-gray-800 dark:text-white/90">{x.header}</b>}
          <Plain text={x.q} />
          {x.options.length > 0 && (
            <ul className="flex list-none flex-wrap gap-1.5 p-0" aria-label={t("live.options")}>
              {x.options.map((o, j) => <li key={j} dir="auto" className="rounded-full border border-warning-500/40 px-2 py-0.5 text-theme-xs text-gray-700 dark:text-gray-200">{o}</li>)}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

function ToolRow({ s }: { s: Item }) {
  const t = useT();
  const mark = s.state === "err" ? <span className="text-error-600 dark:text-error-400" title={t("live.failed")}><Icon name="alert" className="s14" /></span>
    : s.state === "run" ? <span className="text-brand-500" title={t("live.running")}><Icon name="loader" className="s14" /></span>
    : <span className="text-success-600 dark:text-success-400"><Icon name="check" className="s14" /></span>;
  return (
    <li className="flex min-w-0 items-center gap-2 py-1">
      <span className="text-gray-400"><Icon name={actIcon(s.tool || "")} className="s14" /></span>
      <b dir="ltr" title={s.tool} className="shrink-0 text-theme-xs font-semibold text-gray-700 dark:text-gray-300">{actName(s.tool || "")}</b>
      {s.desc && <span dir="auto" title={s.desc} className="min-w-0 flex-1 truncate text-theme-xs text-gray-500 dark:text-gray-400">{s.desc}</span>}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        <time className="tnum text-[11px] text-gray-400">{clock(s.at)}</time>
        {mark}
      </span>
    </li>
  );
}

function Tools({ items, last }: { items: Item[]; last: boolean }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const cut = !all && items.length > TOOLS_SHOWN;
  const shown = cut ? items.slice(items.length - TOOLS_SHOWN) : items;
  return (
    <div className={`rounded-lg bg-strip px-3 py-1.5 ${last ? "ring-1 ring-brand-500/30" : ""}`}>
      {items.length > 1 && <div className="pt-1 text-[11px] text-gray-500 dark:text-gray-400">{t("live.toolCalls", { n: items.length })}</div>}
      {cut && <button type="button" onClick={() => setAll(true)} className="py-1 text-theme-xs font-medium text-brand-600 hover:underline dark:text-brand-400">{t("live.showAllCalls", { n: items.length })}</button>}
      <ul className="m-0 list-none divide-y divide-line/60 p-0">{shown.map((s) => <ToolRow key={s.key} s={s} />)}</ul>
    </div>
  );
}

function Step({ s }: { s: Item }) {
  const t = useT();
  const head = (label: string, tone = "text-gray-500 dark:text-gray-400") => (
    <div className="mb-0.5 flex items-center gap-2"><b className={`text-[11px] font-semibold tracking-wide uppercase ${tone}`}>{label}</b><time className="tnum text-[11px] text-gray-400">{clock(s.at)}</time></div>
  );
  if (s.k === "user") return <div className="rounded-lg border border-line/70 px-3 py-2">{head(t("live.message"))}<Plain text={s.text || ""} /></div>;
  if (s.k === "text") return <div className="px-1">{head(t("live.agentSaid"))}<Plain text={s.text || ""} /></div>;
  if (s.k === "ask" || s.k === "plan") return (
    <div className={`rounded-lg border px-3 py-2 ${s.answered ? "border-line/70" : "border-warning-500/50 bg-warning-50 dark:bg-warning-500/10"}`}>
      {head(t(s.answered ? "live.answered" : s.k === "plan" ? "live.planApproval" : "live.questions"), s.answered ? undefined : "text-warning-700 dark:text-warning-400")}
      <Question q={s} />
    </div>
  );
  if (s.k === "handback") return <div className="rounded-lg border border-success-500/40 px-3 py-2">{head(t("live.report"), "text-success-700 dark:text-success-400")}<Md text={s.text || ""} /></div>;
  return null;
}

function Timeline({ blocks }: { blocks: Block[] }) {
  return (
    <div className="grid gap-2">
      {blocks.map((b, i) => (b.type === "tools" ? <Tools key={b.key} items={b.items} last={i === blocks.length - 1} /> : <Step key={b.key} s={b.item} />))}
    </div>
  );
}

export default function AgentLive({ id, agent, project }: { id: string; agent: Agent; project?: string }) {
  const t = useT();
  const running = agent.state === "run" || agent.state === "wait";
  const { steps, hasEarlier, ready, problem, loadEarlier } = useTranscript(id, running);
  const [limit, setLimit] = useState(STEPS_AT_FIRST);
  const [unseen, setUnseen] = useState(0);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<number | null>(null); // scrollHeight before older steps were added
  const seen = useRef(0);

  const items = useMemo(() => foldSteps(steps), [steps]);
  const { shown, hidden } = useMemo(() => lastN(items, limit), [items, limit]);
  const blocks = useMemo(() => groupItems(shown), [shown]);
  const prompt = useMemo(() => promptOf(items), [items]);
  const latest = useMemo(() => latestText(items), [items]);
  const open = useMemo(() => openQuestions(items), [items]);
  const report = useMemo(() => handbackOf(items), [items]);
  const lastKey = items.length ? items[items.length - 1].key + ":" + items.length : "";

  // Stick to the newest step while following; otherwise count what arrived for the "Jump to latest" pill.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (anchor.current !== null) { el.scrollTop += el.scrollHeight - anchor.current; anchor.current = null; seen.current = items.length; return; }
    if (follow.current) { el.scrollTop = el.scrollHeight; setUnseen(0); }
    else if (items.length > seen.current && seen.current > 0) { const d = items.length - seen.current; setUnseen((u) => u + d); }
    seen.current = items.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastKey]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (follow.current) setUnseen(0);
  };
  const jump = () => { const el = box.current; if (!el) return; follow.current = true; el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }); setUnseen(0); };
  const earlier = async () => {
    if (hidden > 0) { anchor.current = box.current?.scrollHeight ?? null; setLimit((l) => l + MORE); return; }
    setBusy(true);
    anchor.current = box.current?.scrollHeight ?? null;
    const ok = await loadEarlier();
    if (!ok) anchor.current = null;
    else setLimit((l) => l + MORE);
    setBusy(false);
  };

  const bs = boardState(agent);
  const worked = span(workedMs(agent, bs));
  const meta: [string, string][] = [];
  if (project) meta.push([t("live.project"), project]);
  if (agent.branch) meta.push([t("inbox.live.branch"), agent.branch]);
  meta.push([t("live.duration"), worked]);
  if (agent.model) meta.push([t("live.model"), agent.model]);
  const canMore = hidden > 0 || hasEarlier;

  return (
    <div className="grid min-w-0 gap-3">
      <header className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 dir="auto" className="min-w-0 break-words text-theme-lg font-semibold text-gray-800 dark:text-white/90">{agent.name}</h2>
          <span className={`st-pill shrink-0 ${PILL[bs]}`}>{t(`board.s.${bs}`)}</span>
          {running && <span className="inline-flex items-center gap-1 text-theme-xs text-brand-600 dark:text-brand-400"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand-500" />{t("live.live")}</span>}
        </div>
        <dl className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-theme-xs text-gray-500 dark:text-gray-400">
          {meta.map(([k, v]) => <div key={k} className="flex min-w-0 gap-1"><dt>{k}</dt><dd dir="auto" className="m-0 min-w-0 truncate font-medium text-gray-700 dark:text-gray-300">{v}</dd></div>)}
        </dl>
        {agent.parent && <Link href={`/agents/${encodeURIComponent(agent.parent)}`} className="justify-self-start text-theme-xs text-brand-600 hover:underline dark:text-brand-400">{t("live.parent")}</Link>}
      </header>

      {problem === "local" ? <Notice icon="alert">{t("live.localOnly")}</Notice>
        : problem === "gone" && !ready ? <Notice icon="alert">{t("live.noTranscript")}</Notice>
        : problem === "net" && !ready ? <Notice icon="alert">{t("live.unreachable")}</Notice>
        : !ready ? <Notice icon="loader">{t("live.loading")}</Notice>
        : (
          <>
            {prompt && <Prompt text={prompt.text || ""} />}
            {open.length > 0 && (
              <Section title={t("live.questions")} icon="help" tone="border-warning-500/50 bg-warning-50 dark:bg-warning-500/10">
                {open.map((q) => <Question key={q.key} q={q} />)}
              </Section>
            )}
            {report && <Section title={t("live.report")} icon="check-check" tone="border-success-500/40 bg-card"><Md text={report.text || ""} /></Section>}
            {latest && !report && (
              <Section title={t("live.latest")} icon="activity">
                <div className="max-h-56 overflow-y-auto"><Plain text={latest.text || ""} /></div>
              </Section>
            )}
            <section aria-label={t("live.timeline")} className="relative grid min-w-0 gap-2 rounded-xl border border-line/70 bg-card">
              <h3 className="flex items-center gap-2 px-3 pt-3 text-[11px] font-semibold tracking-wider text-gray-500 uppercase dark:text-gray-400"><Icon name="list-checks" className="s14" />{t("live.timeline")}</h3>
              <div ref={box} onScroll={onScroll} tabIndex={0} role="log" aria-live="off" aria-label={t("live.timeline")} className="grid max-h-[62vh] min-h-24 content-start gap-2 overflow-y-auto px-3 pb-3">
                {canMore && <button type="button" onClick={earlier} disabled={busy} className="justify-self-center rounded-lg border border-line px-3 py-1.5 text-theme-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:text-gray-200 dark:hover:bg-white/5">{busy ? t("live.loading") : t("live.loadEarlier")}</button>}
                {blocks.length === 0 ? <p className="text-theme-xs text-gray-500 dark:text-gray-400">{t("live.empty")}</p> : <Timeline blocks={blocks} />}
              </div>
              {unseen > 0 && (
                <button type="button" onClick={jump} className="absolute bottom-3 start-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-brand-500 px-3 py-1.5 text-theme-xs font-medium text-white shadow-theme-md rtl:translate-x-1/2">
                  <Icon name="chevron-down" className="s14" />{t("live.jump")}
                </button>
              )}
            </section>
          </>
        )}
    </div>
  );
}

function Notice({ icon, children }: { icon: string; children: React.ReactNode }) {
  return <p role="status" className="flex items-center gap-2 rounded-xl border border-line/70 bg-card p-3 text-theme-sm text-gray-600 dark:text-gray-300"><Icon name={icon} className="s14" />{children}</p>;
}

