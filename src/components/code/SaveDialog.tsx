"use client";
// LD Code's save, in one dialog: it reads the file on disk again, shows the diff of the disk against the editor's text, and writes
// only after "Write to disk". The server refuses the write when the file on disk is no longer the one the tab opened (its sha-256):
// then (or at once, when the fresh read already shows it) the dialog says so and offers Reload from disk or Compare; Compare shows
// the new disk text against yours, with Overwrite with mine as the explicit way through.
import dynamic from "next/dynamic";
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { nextFocus } from "@/lib/dialogs.mjs";
import { CodeError, errText, normalize, readFile, saveFile, type Saved } from "@/lib/code/api";

const DiffView = dynamic(() => import("./DiffView"), { ssr: false, loading: () => <div className="p-3 text-[12px] text-[var(--ldc-muted)]">…</div> });

export type SaveTab = { path: string; name: string; sha: string; eol: "lf" | "crlf"; mixed: boolean };
type Phase =
  | { k: "loading" }
  | { k: "diff"; disk: string }
  | { k: "conflict"; disk: string; sha: string }
  | { k: "compare"; disk: string; sha: string }
  | { k: "error"; text: string };

export default function SaveDialog({ pid, tab, mine, dark, onClose, onSaved, onReload }: {
  pid: string; tab: SaveTab; mine: string; dark: boolean; onClose: () => void; onSaved: (s: Saved, text: string) => void; onReload: () => void;
}) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>({ k: "loading" });
  const [busy, setBusy] = useState(false);
  const [unified, setUnified] = useState(false);
  useEffect(() => setUnified(window.innerWidth < 900), []); // narrow screens start with the one-column diff
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const tRef = useRef(t); // useT() is new on every render
  tRef.current = t;

  /** Read the disk again; `expect`: the sha the write would be judged against. */
  const look = useCallback(async (expect: string, after409 = false) => {
    setPhase({ k: "loading" });
    try {
      const f = await readFile(pid, tab.path);
      const disk = normalize(f.content);
      setPhase(f.sha !== expect || after409 ? { k: "conflict", disk, sha: f.sha } : { k: "diff", disk });
    } catch (e) {
      setPhase({ k: "error", text: errText(tRef.current, e) });
    }
  }, [pid, tab.path]);
  useEffect(() => { void look(tab.sha); }, [look, tab.sha]);

  const write = async (baseSha: string) => {
    setBusy(true);
    try {
      onSaved(await saveFile(pid, tab.path, mine, baseSha), mine);
    } catch (e) {
      if (e instanceof CodeError && e.code === "conflict") await look(String(e.extra.sha ?? ""), true);
      else setPhase({ k: "error", text: errText(t, e) });
    } finally {
      setBusy(false);
    }
  };

  // focus the dialog's main button; Esc closes (not while writing); Tab stays inside
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    return () => { if (back?.isConnected) back.focus(); };
  }, []);
  useEffect(() => {
    (ref.current?.querySelector<HTMLElement>("[data-main]:not([disabled])") ?? ref.current?.querySelector<HTMLElement>("[data-cancel]"))?.focus();
  }, [phase.k]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) { e.preventDefault(); e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", on, true);
    return () => document.removeEventListener("keydown", on, true);
  }, [busy, onClose]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const els = [...(ref.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
    const i = nextFocus(els.indexOf(document.activeElement as HTMLElement), els.length, e.shiftKey);
    if (i >= 0) { e.preventDefault(); els[i].focus(); }
  };

  const conflict = phase.k === "conflict" || phase.k === "compare";
  const same = phase.k === "diff" && phase.disk === mine;
  const eolName = tab.eol === "crlf" ? "CRLF" : "LF";
  const btn = "inline-flex h-8 items-center gap-1.5 rounded px-3 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50";
  const plain = `${btn} border border-[var(--ldc-border)] text-[var(--ldc-fg)] hover:bg-[var(--ldc-hover)]`;
  const primary = `${btn} bg-[var(--ldc-focus)] text-white hover:brightness-110`;
  const danger = `${btn} bg-error-600 text-white hover:bg-error-700`;
  const showDiff = phase.k === "diff" || phase.k === "compare";

  return (
    <div className="fixed inset-0 z-99999 flex items-center justify-center p-2 sm:p-4">
      <div className="fixed inset-0 bg-black/50 backdrop-blur-[3px]" onClick={() => !busy && onClose()} aria-hidden="true" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        className={`ldc relative flex w-full min-w-0 flex-col overflow-hidden rounded-xl border bg-[var(--ldc-bar)] shadow-2xl ${showDiff ? "h-[min(88dvh,900px)] max-w-6xl" : "max-w-lg"} ${conflict ? "border-error-500/50" : "border-[var(--ldc-border)]"}`}
      >
        <div className="flex items-start gap-3 border-b border-[var(--ldc-border)] px-4 py-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${conflict || phase.k === "error" ? "bg-error-500/15 text-error-600 dark:text-error-400" : "bg-[var(--ldc-active)]"}`}>
            <Icon name={conflict || phase.k === "error" ? "alert" : "save"} className="s16" />
          </span>
          <div className="grid min-w-0 flex-1 gap-1">
            <h2 id={titleId} dir="auto" className="text-[15px] font-semibold break-words">
              {conflict ? t("code.conflict.title") : t("code.save.title", { name: tab.name })}
            </h2>
            <p dir="auto" className="text-[13px] leading-5 text-[var(--ldc-muted)]">
              {conflict ? t("code.conflict.body", { name: tab.name }) : phase.k === "error" ? null : t("code.save.body")}
            </p>
            <p dir="ltr" className="mono truncate text-start text-[11px] text-[var(--ldc-muted)]" title={tab.path}>{tab.path}</p>
          </div>
        </div>

        {phase.k === "loading" && <p className="px-4 py-6 text-[13px] text-[var(--ldc-muted)]">{t("code.loading")}</p>}
        {phase.k === "error" && <p role="alert" dir="auto" className="m-4 rounded border border-error-500/40 bg-error-500/10 px-3 py-2 text-[13px] text-error-700 dark:text-error-300">{phase.text}</p>}
        {showDiff && (
          <>
            <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--ldc-border)] px-4 py-1.5 text-[12px] text-[var(--ldc-muted)]">
              {!unified && (
                <span dir="ltr" className="flex min-w-0 flex-1 gap-4">
                  <span className="w-1/2 truncate">← {t("code.save.disk")}</span>
                  <span className="w-1/2 truncate">{t("code.save.mine")} →</span>
                </span>
              )}
              {unified && <span className="flex-1" dir="auto">{t("code.save.disk")} / {t("code.save.mine")}</span>}
              <span role="group" className="flex shrink-0 overflow-hidden rounded border border-[var(--ldc-border)]">
                <button type="button" aria-pressed={!unified} onClick={() => setUnified(false)} className={`px-2 py-0.5 ${!unified ? "bg-[var(--ldc-active)] text-[var(--ldc-fg)]" : ""}`}>{t("code.save.side")}</button>
                <button type="button" aria-pressed={unified} onClick={() => setUnified(true)} className={`px-2 py-0.5 ${unified ? "bg-[var(--ldc-active)] text-[var(--ldc-fg)]" : ""}`}>{t("code.save.unified")}</button>
              </span>
            </div>
            <div className="min-h-0 flex-1 bg-[var(--ldc-bg)]">
              {same ? <p className="p-4 text-[13px]" dir="auto">{t("code.save.noChanges")}</p> : <DiffView path={tab.path} disk={phase.disk} mine={mine} dark={dark} unified={unified} />}
            </div>
          </>
        )}

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--ldc-border)] px-4 py-3">
          {phase.k === "diff" && !same && <span dir="auto" className="me-auto text-[12px] text-[var(--ldc-muted)]">{tab.mixed ? t("code.save.mixed", { eol: eolName }) : t("code.save.eol", { eol: eolName })}</span>}
          {phase.k === "compare" && <span dir="auto" className="me-auto text-[12px] text-[var(--ldc-muted)]">{t("code.conflict.overwriteNote")}</span>}
          <button type="button" data-cancel onClick={onClose} disabled={busy} className={plain}>{phase.k === "error" ? t("code.close") : t("code.cancel")}</button>
          {conflict && (
            <button type="button" onClick={onReload} disabled={busy} className={plain}>
              <Icon name="refresh" className="s14" />
              {t("code.conflict.reload")}
            </button>
          )}
          {phase.k === "conflict" && (
            <button type="button" data-main onClick={() => setPhase({ k: "compare", disk: phase.disk, sha: phase.sha })} className={primary}>
              <Icon name="git-compare" className="s14" />
              {t("code.conflict.compare")}
            </button>
          )}
          {phase.k === "compare" && (
            <button type="button" onClick={() => void write(phase.sha)} disabled={busy} className={danger}>
              <Icon name="save" className="s14" />
              {busy ? t("code.save.saving") : t("code.conflict.overwrite")}
            </button>
          )}
          {phase.k === "diff" && (
            <button type="button" data-main onClick={() => void write(tab.sha)} disabled={busy || same} className={primary}>
              <Icon name="save" className="s14" />
              {busy ? t("code.save.saving") : t("code.save.confirm")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
