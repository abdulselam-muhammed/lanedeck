"use client";
// "New session" (#125, one click since #133): the one dialog for leaving a big main session for a fresh one, mounted once by
// AppShell and opened from a session card, a table row, the critical banner or a context toast (src/lib/newSession.ts).
// It asks for one thing, the name of the new session (prefilled: the old name plus " (2)"), and Start does the rest on the
// server (server/session/oneclick.mjs): the checks, the missing rules block, the handoff through a fork when it is missing or
// stale, a secret scan that stops everything, the git state (reported, never committed or pushed), the new session on the old
// one's surface (Claude Desktop or a terminal) with its first message, and the old -> new link. The dialog shows each step as it
// runs (polled), then "done" with the name, or where it stopped and why. The run goes on when the dialog is closed.
// Styled like the Git page's confirm dialogs (src/components/git/ActionDialog.tsx).
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { CliAuthFix, cliBlocked } from "@/components/common/CliAuth";
import { ContinuedChip } from "@/components/agents/ContinuedChip";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { nextFocus } from "@/lib/dialogs.mjs";
import { span } from "@/lib/board.mjs";
import {
  NewSessionError, closeNewSession, copyText, getChecks, getRun, openNewSession, refreshLinks, reopenRun, startRun, useNewSession, useSessionLink,
  type ChecksReply, type CheckStatus, type NewSessionTarget, type OneClickRun, type RunStep, type StepState,
} from "@/lib/newSession";
import { shortTokens } from "../../../server/context-logic.mjs";

const MARK: Record<CheckStatus, { icon: string; cls: string }> = {
  ok: { icon: "circle-check", cls: "text-success-600 dark:text-success-400" },
  warn: { icon: "alert", cls: "text-warning-600 dark:text-warning-400" },
  fail: { icon: "x", cls: "text-error-600 dark:text-error-400" },
};
const STEP: Record<StepState, { icon: string; cls: string }> = {
  pending: { icon: "circle", cls: "text-gray-300 dark:text-gray-600" },
  running: { icon: "loader", cls: "animate-spin text-brand-600 dark:text-brand-300" },
  done: { icon: "circle-check", cls: "text-success-600 dark:text-success-400" },
  skipped: { icon: "minus", cls: "text-gray-400 dark:text-gray-500" },
  warn: { icon: "alert", cls: "text-warning-600 dark:text-warning-400" },
  failed: { icon: "x", cls: "text-error-600 dark:text-error-400" },
};

/** A line of text to copy: the text in a mono box and a Copy button that says "Copied" for a moment. */
export function CopyLine({ text, label }: { text: string; label: string }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const id = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(id);
  }, [state]);
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 items-stretch gap-2">
        <pre dir="ltr" aria-label={label} className="mono m-0 min-w-0 flex-1 rounded-lg border border-line/70 bg-strip/60 px-3 py-2 text-start text-[12px] leading-[18px] whitespace-pre-wrap text-gray-800 [overflow-wrap:anywhere] dark:text-gray-200">{text}</pre>
        <button type="button" className="btn btn-ghost shrink-0 self-start" onClick={async () => setState((await copyText(text)) ? "ok" : "fail")} aria-label={`${t("ns.copy")}: ${label}`}>
          <Icon name={state === "ok" ? "check" : "copy"} className="s14" />
          {state === "ok" ? t("ns.copied") : t("ns.copy")}
        </button>
      </div>
      {state === "fail" && <span role="alert" className="text-theme-xs text-error-600 dark:text-error-400">{t("ns.copyFailed")}</span>}
    </div>
  );
}

/** The checks, one line each: a mark (ok / warning / problem) and the reason. */
export function CheckList({ checks }: { checks: ChecksReply["checks"] }) {
  const t = useT();
  return (
    <ul className="m-0 grid list-none gap-1.5 p-0">
      {checks.map((c) => (
        <li key={c.id} className="flex items-start gap-2 text-theme-sm leading-5 text-gray-700 dark:text-gray-300">
          <span className={`mt-0.5 shrink-0 ${MARK[c.status].cls}`} role="img" aria-label={t(`ns.status.${c.status}`)}><Icon name={MARK[c.status].icon} className="s14" /></span>
          <span dir="auto" className="min-w-0 break-words">{t(c.key, c.vars)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function NewSessionDialog() {
  const target = useNewSession();
  if (!target) return null;
  return <Dialog key={`${target.pid}:${target.sid}`} target={target} />;
}

/** The text of one step: its own line, with a reason code (`why`) put in words. */
function stepText(t: ReturnType<typeof useT>, s: Pick<RunStep, "key" | "vars">): string {
  if (!s.key) return "";
  const why = s.vars?.why;
  if (why == null) return t(s.key, s.vars);
  const reason = s.key === "ns.one.err.fork" ? t(`ns.fix.err.${why}`) : t(`ns.one.err.${why}`);
  return t(s.key, { ...s.vars, why: reason });
}

/** The steps of a run, one line each: a mark, the step's name, what it did (and, while it runs, for how long). */
function StepList({ run, now }: { run: OneClickRun; now: number }) {
  const t = useT();
  return (
    <ol className="m-0 grid list-none gap-2 p-0" aria-label={t("ns.one.stepsTitle")}>
      {run.steps.map((s) => {
        const text = stepText(t, s);
        return (
          <li key={s.id} className="flex items-start gap-2.5 text-theme-sm leading-5">
            <span className={`mt-0.5 shrink-0 ${STEP[s.state].cls}`} role="img" aria-label={t(`ns.one.state.${s.state}`)}><Icon name={STEP[s.state].icon} className="s16" /></span>
            <span className="grid min-w-0 gap-0.5">
              <span dir="auto" className={`font-medium ${s.state === "pending" ? "text-gray-400 dark:text-gray-500" : "text-gray-800 dark:text-gray-200"}`}>
                {t(`ns.one.step.${s.id}`)}
                {s.state === "running" && s.startedAt ? <span className="ms-2 font-normal text-muted tabular-nums">{span(Math.max(0, now - s.startedAt))}</span> : null}
              </span>
              {text && <span dir="auto" className={`break-words ${s.state === "failed" ? "text-error-700 dark:text-error-300" : s.state === "warn" ? "text-warning-800 dark:text-warning-200" : "text-gray-500 dark:text-gray-400"}`}>{text}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** What is not committed or pushed: shown, never fixed (that stays the human's call). */
function GitWarning({ git }: { git: NonNullable<OneClickRun["git"]> }) {
  const t = useT();
  const parts = [
    git.dirty ? t(git.dirty === 1 ? "ns.one.git.dirtyOne" : "ns.one.git.dirty", { n: git.dirty }) : null,
    git.ahead ? t(git.ahead === 1 ? "ns.one.git.aheadOne" : "ns.one.git.ahead", { n: git.ahead, upstream: git.upstream ?? "" }) : null,
    git.noUpstream ? t("ns.one.git.noUpstream", { branch: git.branch ?? "" }) : null,
  ].filter(Boolean) as string[];
  return (
    <div role="note" className="grid gap-1 rounded-lg border border-warning-500/40 bg-warning-500/10 p-3">
      <p className="m-0 flex items-start gap-2 text-theme-sm font-semibold text-warning-800 dark:text-warning-200"><Icon name="git-branch" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t("ns.one.git.title")}</span></p>
      <ul className="m-0 grid list-disc gap-0.5 ps-9 text-theme-sm text-gray-700 dark:text-gray-300">{parts.map((p) => <li key={p} dir="auto">{p}</li>)}</ul>
      <p dir="auto" className="m-0 text-theme-xs text-gray-600 dark:text-gray-400">{t("ns.one.git.help")}</p>
    </div>
  );
}

/**
 * The end of a run: done (where the new session is, what to do if anything), made but not opened in Desktop (open it again,
 * `/resume`, or the command), or where it stopped and why.
 */
function RunEnd({ run, onRetry, onReopen, reopening, reopenErr }: { run: OneClickRun; onRetry: () => void; onReopen: () => void; reopening: boolean; reopenErr: string | null }) {
  const t = useT();
  if (run.state === "done" && run.result?.how === "desktop-unopened") {
    const r = run.result;
    return (
      <div className="grid gap-3">
        <div role="alert" className="grid gap-2 rounded-lg border border-warning-500/40 bg-warning-500/10 p-3">
          <p className="m-0 flex items-start gap-2 text-theme-sm font-semibold text-warning-800 dark:text-warning-200"><Icon name="alert" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t(r.maybeOpen ? "ns.one.unopened.maybeTitle" : r.noDesktop ? "ns.one.unopened.noDesktopTitle" : "ns.one.unopened.title", { name: r.name })}</span></p>
          <p dir="auto" className="m-0 text-theme-sm text-gray-700 dark:text-gray-300">{t(r.maybeOpen ? "ns.one.unopened.maybeBody" : r.noDesktop ? "ns.one.unopened.noDesktopBody" : r.folderOpened ? "ns.one.unopened.folderBody" : "ns.one.unopened.body", { name: r.name })}</p>
          {run.detail && <pre dir="ltr" className="mono m-0 max-h-28 overflow-auto text-[12px] whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">{run.detail}</pre>}
          <button type="button" className="btn btn-tonal w-fit" onClick={onReopen} disabled={reopening}>
            <Icon name={reopening ? "loader" : "external"} className={`s14 ${reopening ? "animate-spin" : ""}`} />{t("ns.one.unopened.reopen")}
          </button>
          {reopenErr && <span role="alert" dir="auto" className="text-theme-xs text-error-700 dark:text-error-300">{t(`ns.one.err.${reopenErr}`)}</span>}
        </div>
        <section className="grid gap-1.5" aria-label={t("ns.one.unopened.resumeTitle", { name: r.name })}>
          <span dir="auto" className="text-theme-xs text-gray-600 dark:text-gray-400">{t("ns.one.unopened.resumeTitle", { name: r.name })}</span>
          <CopyLine text="/resume" label="/resume" />
        </section>
        {r.noDesktop && run.terminalCommand && (
          <section className="grid gap-1.5" aria-label={t("ns.one.unopened.terminalTitle")}>
            <span dir="auto" className="text-theme-xs text-gray-600 dark:text-gray-400">{t("ns.one.unopened.terminalTitle")}</span>
            <CopyLine text={run.terminalCommand} label={t("ns.one.unopened.terminalTitle")} />
          </section>
        )}
        {run.openCommand && !r.noDesktop && (
          <section className="grid gap-1.5" aria-label={t("ns.one.unopened.commandTitle")}>
            <span dir="auto" className="text-theme-xs text-gray-600 dark:text-gray-400">{t("ns.one.unopened.commandTitle")}</span>
            <CopyLine text={run.openCommand} label={t("ns.one.unopened.commandTitle")} />
          </section>
        )}
      </div>
    );
  }
  if (run.state === "done" && run.result) {
    const r = run.result;
    const key = r.how === "desktop-folder" ? `ns.one.done.folder.${r.hint ?? "paste"}` : `ns.one.done.${r.how}`;
    return (
      <div className="grid gap-3">
        <div role="status" className="grid gap-1 rounded-lg border border-success-500/40 bg-success-500/10 p-3">
          <p className="m-0 flex items-start gap-2 text-theme-sm font-semibold text-success-800 dark:text-success-200"><Icon name="circle-check" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t("ns.one.doneTitle", { name: r.name })}</span></p>
          <p dir="auto" className="m-0 text-theme-sm text-gray-700 dark:text-gray-300">{t(key, { name: r.name })}</p>
        </div>
        {r.message && (
          <section className="grid gap-1.5" aria-label={t("ns.first.title")}>
            <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">{t("ns.first.title")}</span>
            <CopyLine text={r.message} label={t("ns.first.title")} />
          </section>
        )}
        {run.detail && r.how === "desktop-folder" && <pre dir="ltr" className="mono m-0 max-h-28 overflow-auto rounded-lg bg-strip/60 px-3 py-2 text-[12px] whitespace-pre-wrap break-words text-gray-600 dark:text-gray-400">{run.detail}</pre>}
      </div>
    );
  }
  const err = run.error ?? "failed";
  const stepId = run.steps.find((s) => s.state === "failed")?.id;
  return (
    <div role="alert" className="grid gap-2 rounded-lg border border-error-500/40 bg-error-500/10 p-3">
      <p className="m-0 flex items-start gap-2 text-theme-sm font-semibold text-error-700 dark:text-error-300">
        <Icon name="alert" className="s16 mt-0.5 shrink-0" />
        <span dir="auto">{stepId ? t("ns.one.stoppedAt", { step: t(`ns.one.step.${stepId}`) }) : t("ns.one.stopped")}</span>
      </p>
      <p dir="auto" className="m-0 text-theme-sm text-gray-800 dark:text-gray-200">{stepText(t, { key: `ns.one.err.${err}`, vars: run.vars })}</p>
      <p dir="auto" className="m-0 text-theme-xs text-gray-600 dark:text-gray-400">{t(err === "secret" || err === "secrets" ? "ns.one.nothingSentSecret" : "ns.one.nothingSent")}</p>
      {run.detail && <pre dir="ltr" className="mono m-0 max-h-32 overflow-auto text-[12px] whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">{run.detail}</pre>}
      <button type="button" className="btn btn-tonal w-fit" onClick={onRetry}><Icon name="refresh" className="s14" />{t("ns.one.retry")}</button>
    </div>
  );
}

function Dialog({ target }: { target: NewSessionTarget }) {
  const t = useT();
  const [data, setData] = useState<ChecksReply | null>(null);
  const [loadErr, setLoadErr] = useState<NewSessionError | null>(null);
  const [name, setName] = useState("");
  const [run, setRun] = useState<OneClickRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [startErr, setStartErr] = useState<NewSessionError | null>(null);
  const [showChecks, setShowChecks] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const nameId = useId();
  const formId = `${nameId}-form`;

  const load = useCallback(async () => {
    try {
      const d = await getChecks(target.pid, target.sid);
      setData(d); setLoadErr(null);
      setName((n) => n || d.suggestedName);
      // a run of this session that runs, or ended a moment ago, shows at once
      if (d.run && d.run.sid === target.sid) setRun(d.run);
    } catch (e) { setLoadErr(e instanceof NewSessionError ? e : new NewSessionError("failed")); }
  }, [target.pid, target.sid]);
  useEffect(() => { void load(); }, [load]);

  // poll the run while it runs; when it ends, the cards fetch the links again
  const running = run?.state === "running";
  useEffect(() => {
    if (!running) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => { getRun(target.pid).then((r) => { if (r && r.sid === target.sid) setRun(r); }).catch(() => {}); }, 1500);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [running, target.pid, target.sid]);
  const ended = run != null && !running;
  useEffect(() => { if (ended) refreshLinks(target.pid); }, [ended, target.pid]);

  // focus the name first (else Close), give focus back on close, no page scroll behind; Esc closes
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = overflow; if (back && back.isConnected) back.focus(); };
  }, []);
  const view = !data ? "load" : run ? `run-${run.state}` : "name";
  useEffect(() => {
    (ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current?.querySelector<HTMLElement>("[data-cancel]"))?.focus();
  }, [view]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === "Escape" && !starting) { e.preventDefault(); closeNewSession(); } };
    document.addEventListener("keydown", on);
    return () => document.removeEventListener("keydown", on);
  }, [starting]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const els = [...(ref.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? [])];
    const i = nextFocus(els.indexOf(document.activeElement as HTMLElement), els.length, e.shiftKey);
    if (i >= 0) { e.preventDefault(); els[i].focus(); }
  };

  const go = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!data || starting || !name.trim()) return;
    setStarting(true); setStartErr(null);
    try { const r = await startRun(target.pid, target.sid, name.trim()); setRun(r.run); setNow(Date.now()); }
    catch (err) { setStartErr(err instanceof NewSessionError ? err : new NewSessionError("failed")); }
    finally { setStarting(false); }
  };
  const retry = () => { setRun(null); setStartErr(null); void load(); };
  // "Open it again": only the open step, on the server (never the fork or the first turn)
  const [reopening, setReopening] = useState(false);
  const [reopenErr, setReopenErr] = useState<string | null>(null);
  const reopen = async () => {
    if (reopening) return;
    setReopening(true); setReopenErr(null);
    try { const r = await reopenRun(target.pid, target.sid); setRun(r.run); setNow(Date.now()); }
    catch (err) { setReopenErr(err instanceof NewSessionError ? err.code : "failed"); }
    finally { setReopening(false); }
  };

  const size = data?.session?.tokens != null ? shortTokens(data.session.tokens) : null;
  const where = data ? `ns.one.where.${data.surface}${data.surfaceFrom === "settings" ? "Settings" : data.surfaceFrom === "platform" ? "Platform" : ""}` : null;
  const signedOut = !!data && data.cli.found && cliBlocked(data.cli.auth);
  return (
    <div className="fixed inset-y-0 start-0 z-99999 flex w-screen max-w-full items-center justify-center overflow-x-hidden overflow-y-auto p-4">
      <div className="toast-in fixed inset-0 bg-black/45 backdrop-blur-[2px]" onClick={() => !starting && closeNewSession()} aria-hidden="true" />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}
        className="relative my-auto grid w-full max-w-[min(560px,calc(100vw-2rem))] gap-4 toast-in rounded-2xl border border-line bg-[var(--pop)] p-5 shadow-[var(--shadow-modal)] sm:p-6">
        <div className="flex items-start gap-3.5">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-strip text-brand-600 dark:text-brand-300"><Icon name="plus" className="s18" /></span>
          <div className="grid min-w-0 gap-1.5 pt-0.5">
            <h2 id={titleId} dir="auto" className="text-base font-semibold break-words text-gray-800 dark:text-white/90">{t("ns.title")}</h2>
            <p dir="auto" className="m-0 text-theme-sm leading-6 break-words text-gray-500 dark:text-gray-400">{size ? t("ns.subtitle", { name: target.name, size }) : target.name}</p>
          </div>
        </div>

        {loadErr && !data ? (
          <p role="alert" className="m-0 flex items-start gap-2 text-theme-sm text-error-700 dark:text-error-300">
            <Icon name="alert" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t("ns.loadFailed")} {t(`ns.err.${loadErr.code}`)}</span>
          </p>
        ) : !data ? (
          <p className="m-0 flex items-center gap-2 text-theme-sm text-gray-500 dark:text-gray-400"><Icon name="loader" className="s14 animate-spin" />{t("ns.loading")}</p>
        ) : run ? (
          <div className="grid gap-4">
            <StepList run={run} now={now} />
            {run.git && <GitWarning git={run.git} />}
            {running ? <span dir="auto" className="text-theme-xs text-muted">{t("ns.one.runningHelp")}</span> : <RunEnd run={run} onRetry={retry} onReopen={() => void reopen()} reopening={reopening} reopenErr={reopenErr} />}
          </div>
        ) : (
          <form id={formId} className="grid gap-3" onSubmit={(e) => void go(e)}>
            <p dir="auto" className="m-0 text-theme-sm leading-6 text-gray-700 dark:text-gray-300">{t("ns.one.intro")}</p>
            <label htmlFor={nameId} className="grid gap-1.5">
              <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">{t("ns.one.nameLabel")}</span>
              <input id={nameId} data-autofocus dir="auto" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={starting}
                className="h-10 w-full min-w-0 rounded-lg border border-line bg-transparent px-3 text-theme-sm text-gray-800 outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 dark:text-white/90" />
            </label>
            {where && <span dir="auto" className="flex items-start gap-1.5 text-theme-xs text-gray-600 dark:text-gray-400"><Icon name={data.surface === "terminal" ? "terminal" : "monitor"} className="s14 mt-px shrink-0" />{t(where)}</span>}
            {!data.cli.found && (
              <p role="alert" className="m-0 flex items-start gap-2 rounded-lg border border-warning-500/40 bg-warning-500/10 p-3 text-theme-sm text-warning-800 dark:text-warning-200">
                <Icon name="alert" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t("ns.cliMissing")}</span>
              </p>
            )}
            {signedOut && data.cli.auth && (
              <div role="alert" className="grid gap-2 rounded-lg border border-warning-500/40 bg-warning-500/10 p-3">
                <p className="m-0 flex items-start gap-2 text-theme-sm font-semibold text-warning-800 dark:text-warning-200"><Icon name="alert" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t("ns.one.err.not_logged_in")}</span></p>
                <CliAuthFix auth={data.cli.auth} />
              </div>
            )}
            {startErr && (
              <p role="alert" className="m-0 flex items-start gap-2 text-theme-sm text-error-700 dark:text-error-300"><Icon name="alert" className="s16 mt-0.5 shrink-0" /><span dir="auto">{t(`ns.one.err.${startErr.code}`)}</span></p>
            )}
            <button type="button" className="inline-flex w-fit items-center gap-1 text-theme-xs font-medium text-brand-700 hover:underline dark:text-brand-300" aria-expanded={showChecks} onClick={() => setShowChecks((v) => !v)}>
              <Icon name={showChecks ? "chevron-down" : "chevron-right"} className="s14 rtl:-scale-x-100" />{t("ns.one.showChecks")}
            </button>
            {showChecks && <CheckList checks={data.checks} />}
          </form>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" data-cancel className="btn btn-ghost" onClick={closeNewSession} disabled={starting}>{t("ns.close")}</button>
          {data && !run && (
            <button type="submit" form={formId} className="btn btn-solid" disabled={!data.cli.found || signedOut || starting || !name.trim()}>
              <Icon name={starting ? "loader" : "send"} className={`s14 ${starting ? "animate-spin" : ""}`} />{t("ns.one.start")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The "New session" button of a main session (cards, table rows, the banner), and, once the session was continued in a new
 * one, a "Continued in <name>" chip before it (its menu opens the new session or undoes the note: ContinuedChip). Nothing for a
 * session of no configured project.
 */
export function NewSessionButton({ pid, sid, name, className = "" }: { pid: string; sid: string; name: string; className?: string }) {
  const t = useT();
  const link = useSessionLink(pid, sid);
  if (!pid || pid === "other") return null;
  const button = (
    <button type="button" title={t("ns.buttonTitle")} onClick={(e) => { e.stopPropagation(); openNewSession({ pid, sid, name }); }}
      className={className || "inline-flex items-center gap-1 rounded-md px-2 py-1 text-theme-xs font-medium text-brand-700 hover:bg-brand-500/10 dark:text-brand-300"}>
      <Icon name="plus" className="s14" />{t("ns.button")}
    </button>
  );
  if (!link) return button;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
      <ContinuedChip pid={pid} link={link} />
      {button}
    </span>
  );
}
