"use client";
// The confirmation of one git action: what it does in plain words, its few fields (a branch or tag name, a message, "switch to it"),
// and, live, the EXACT commands the server would run for those values (a dry run). Run sends those same commands back; the server
// refuses if they would now be different. A failure stays in the dialog with git's own message, so it can be read.
import React, { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { nextFocus } from "@/lib/dialogs.mjs";
import { ActionError, previewAction, runAction, type ActionParams, type ActionResult } from "@/lib/git/actions";

export type Field = "name" | "tagName" | "stashMessage" | "annotated" | "switch";
/** One action to confirm. `message`: a commit's message, shown as it will be written; `after`: called once it ran (e.g. clear the commit box). */
export type ActionSpec = { params: ActionParams; title: string; body: string; fields?: Field[]; icon?: string; tone?: "danger"; message?: string; after?: (r: ActionResult) => void };

type Preview = { key: string; steps?: string[]; error?: ActionError };

export function ActionDialog({ pid, token, spec, onClose, onDone, onChanged }: { pid: string; token: string; spec: ActionSpec; onClose: () => void; onDone: (r: ActionResult) => void; onChanged: () => void }) {
  const t = useT();
  const fields = spec.fields ?? [];
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [annotated, setAnnotated] = useState(false);
  const [sw, setSw] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<ActionError | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const nameId = useId();
  const msgId = useId();

  const params: ActionParams = { ...spec.params };
  if (fields.includes("name") || fields.includes("tagName")) params.name = name.trim();
  if (fields.includes("stashMessage")) params.message = message;
  if (fields.includes("annotated")) {
    params.annotated = annotated;
    if (annotated) params.message = message;
  }
  if (fields.includes("switch")) params.checkout = sw;
  const key = JSON.stringify(params);
  const needsName = fields.includes("name") || fields.includes("tagName");

  // the dry run, debounced while typing
  useEffect(() => {
    if (needsName && !params.name) {
      setPreview(null);
      return;
    }
    let dead = false;
    const p = JSON.parse(key) as ActionParams;
    const id = setTimeout(
      () => {
        previewAction(pid, token, p)
          .then((r) => !dead && setPreview({ key, steps: r.steps }))
          .catch((e) => !dead && setPreview({ key, error: e instanceof ActionError ? e : new ActionError("failed", String(e)) }));
      },
      needsName || fields.includes("stashMessage") || fields.includes("annotated") ? 300 : 0,
    );
    return () => {
      dead = true;
      clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the params
  }, [pid, token, key]);

  // focus: the first field, else Cancel; give focus back on close; no page scroll behind
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const first = ref.current?.querySelector<HTMLElement>("input, [data-cancel]");
    first?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (back && back.isConnected) back.focus();
    };
  }, []);

  // Esc closes (not while git runs), wherever the focus is; after a failure the focus goes to Close
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", on);
    return () => document.removeEventListener("keydown", on);
  }, [running, onClose]);
  useEffect(() => {
    if (failure) ref.current?.querySelector<HTMLElement>("[data-cancel]")?.focus();
  }, [failure]);

  const ready = !!preview?.steps && preview.key === key && !running && !failure;
  const run = async () => {
    if (!ready || !preview?.steps) return;
    setRunning(true);
    try {
      const r = await runAction(pid, token, params, preview.steps);
      onChanged();
      onDone(r);
    } catch (e) {
      onChanged();
      setFailure(e instanceof ActionError ? e : new ActionError("failed", String(e)));
    } finally {
      setRunning(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      const els = [...(ref.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])") ?? [])];
      const i = nextFocus(els.indexOf(document.activeElement as HTMLElement), els.length, e.shiftKey);
      if (i >= 0) {
        e.preventDefault();
        els[i].focus();
      }
    }
  };

  const input = "h-9 w-full rounded-lg border border-line/70 bg-transparent px-2.5 text-theme-sm text-gray-800 outline-none focus:border-brand-400 dark:text-gray-200";
  const danger = spec.tone === "danger";
  return (
    <div className="fixed inset-y-0 start-0 z-99999 flex w-screen max-w-full items-center justify-center overflow-x-hidden overflow-y-auto p-4">
      <div className="fixed inset-0 bg-gray-950/50 backdrop-blur-[6px]" onClick={() => !running && onClose()} aria-hidden="true" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        className={`relative grid w-full max-w-[min(480px,calc(100vw-2rem))] gap-4 rounded-2xl border bg-[var(--pop)] p-5 shadow-[0_0_44px_var(--glow),0_18px_48px_rgb(0_0_0/.28)] sm:p-6 ${danger ? "border-error-500/40" : "border-line"}`}
      >
        <div className="flex items-start gap-3.5">
          <span className={`grid h-11 w-11 shrink-0 place-items-center rounded-full ${danger ? "bg-error-500/15 text-error-600 dark:text-error-400" : "bg-strip text-brand-600 dark:text-brand-300"}`}>
            <Icon name={spec.icon ?? "git-branch"} className="s18" />
          </span>
          <div className="grid min-w-0 gap-1.5 pt-0.5">
            <h2 id={titleId} dir="auto" className="text-base font-semibold break-words text-gray-800 dark:text-white/90">
              {spec.title}
            </h2>
            <p dir="auto" className="text-theme-sm leading-6 break-words text-gray-500 dark:text-gray-400">
              {spec.body}
            </p>
          </div>
        </div>

        {fields.length > 0 && !failure && (
          <div className="grid gap-3">
            {needsName && (
              <label htmlFor={nameId} className="grid gap-1 text-theme-xs font-medium text-gray-700 dark:text-gray-300">
                {t(fields.includes("tagName") ? "git.act.field.tagName" : "git.act.field.branchName")}
                <input
                  id={nameId}
                  dir="ltr"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void run()}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={200}
                  className={`mono ${input}`}
                />
              </label>
            )}
            {fields.includes("annotated") && (
              <label className="flex items-center gap-2 text-theme-sm text-gray-700 dark:text-gray-300">
                <input type="checkbox" checked={annotated} onChange={(e) => setAnnotated(e.target.checked)} className="h-4 w-4 accent-brand-500" />
                {t("git.act.field.annotated")}
              </label>
            )}
            {(fields.includes("stashMessage") || (fields.includes("annotated") && annotated)) && (
              <label htmlFor={msgId} className="grid gap-1 text-theme-xs font-medium text-gray-700 dark:text-gray-300">
                {t(fields.includes("stashMessage") ? "git.act.field.stashMessage" : "git.act.field.tagMessage")}
                <input id={msgId} dir="auto" value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void run()} maxLength={500} autoComplete="off" className={input} />
              </label>
            )}
            {fields.includes("switch") && (
              <label className="flex items-center gap-2 text-theme-sm text-gray-700 dark:text-gray-300">
                <input type="checkbox" checked={sw} onChange={(e) => setSw(e.target.checked)} className="h-4 w-4 accent-brand-500" />
                {t("git.act.field.switch")}
              </label>
            )}
          </div>
        )}

        {spec.message && !failure && (
          <div className="grid gap-1.5">
            <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">{t("git.commit.message")}</span>
            <p dir="auto" className="m-0 max-h-40 overflow-auto rounded-lg border border-line/70 px-3 py-2 text-theme-sm leading-6 whitespace-pre-wrap text-gray-800 [overflow-wrap:anywhere] dark:text-gray-200">
              {spec.message}
            </p>
          </div>
        )}

        {failure ? (
          <div role="alert" className="grid gap-2 rounded-lg border border-error-500/40 bg-error-500/10 p-3">
            <p className="flex items-start gap-2 text-theme-sm font-medium text-error-700 dark:text-error-300">
              <Icon name="alert" className="s16 mt-0.5 shrink-0" />
              <span dir="auto">{failure.message}</span>
            </p>
            {failure.detail && (
              <pre dir="ltr" className="mono m-0 max-h-48 overflow-auto rounded-md bg-black/5 p-2 text-[12px] leading-[18px] whitespace-pre-wrap break-words text-gray-700 dark:bg-white/5 dark:text-gray-300">
                {failure.detail}
              </pre>
            )}
          </div>
        ) : (
          <div className="grid gap-1.5">
            <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">{t("git.act.willRun")}</span>
            {preview?.error && preview.key === key ? (
              <p dir="auto" className="flex items-start gap-2 text-theme-sm text-warning-700 dark:text-warning-300">
                <Icon name="alert" className="s16 mt-0.5 shrink-0" />
                {preview.error.message}
              </p>
            ) : (
              <pre dir="ltr" className="mono m-0 min-h-[34px] rounded-lg border border-line/70 bg-strip/60 px-3 py-2 text-start text-[12px] leading-[18px] whitespace-pre-wrap text-gray-800 [overflow-wrap:anywhere] dark:text-gray-200">
                {preview?.steps && preview.key === key ? preview.steps.join("\n") : needsName && !params.name ? "" : t("git.act.checking")}
              </pre>
            )}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" data-cancel className="btn btn-ghost" onClick={onClose} disabled={running}>
            {failure ? t("git.detail.close") : t("dialog.cancel")}
          </button>
          {!failure && (
            <button type="button" className={`btn ${danger ? "btn-danger" : "btn-solid"}`} onClick={() => void run()} disabled={!ready}>
              <Icon name={running ? "loader" : "check"} className={`s14 ${running ? "animate-spin" : ""}`} />
              {running ? t("git.act.running") : t("git.act.run")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
