"use client";
// LD Code's quick open (Ctrl+P): type part of a file name, arrows to move, Enter to open, Esc to close. Searches the project's file
// list (tracked and untracked, not ignored), fetched once when the page first needs it.
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import type { FileList } from "@/lib/code/api";
import { rankFiles } from "@/lib/code/match";

export default function QuickOpen({ files, onPick, onClose }: { files: FileList | null; onPick: (path: string) => void; onClose: () => void }) {
  const t = useT();
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const hits = useMemo(() => (files ? rankFiles(files.files, q, 60) : []), [files, q]);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => { if (back?.isConnected) back.focus(); };
  }, []);
  useEffect(() => setAt(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setAt((i) => Math.min(hits.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (hits[at]) onPick(hits[at]); }
    else if (e.key === "Escape") { e.preventDefault(); onClose(); }
  };
  return (
    <div className="fixed inset-0 z-99999 flex justify-center bg-black/30 px-2 pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={t("code.quick.label")} className="ldc flex max-h-[60vh] w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-lg border border-[var(--ldc-border)] bg-[var(--ldc-bar)] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-[var(--ldc-border)] px-3 py-2">
          <Icon name="search" className="s14 shrink-0 opacity-70" />
          <input
            ref={input}
            dir="auto"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            placeholder={t("code.quick.ph")}
            aria-label={t("code.quick.label")}
            role="combobox"
            aria-expanded="true"
            aria-controls="ldc-quick-list"
            aria-activedescendant={hits[at] ? `ldc-q-${at}` : undefined}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent text-[13px] text-[var(--ldc-fg)] outline-none placeholder:text-[var(--ldc-muted)]"
          />
        </div>
        <ul ref={list} id="ldc-quick-list" role="listbox" dir="ltr" className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-1">
          {!files ? (
            <li className="px-2 py-1.5 text-[12px] text-[var(--ldc-muted)]">{t("code.loading")}</li>
          ) : hits.length === 0 ? (
            <li className="px-2 py-1.5 text-[12px] text-[var(--ldc-muted)]">{t("code.noMatch")}</li>
          ) : (
            hits.map((p, i) => {
              const s = p.lastIndexOf("/");
              return (
                <li key={p} id={`ldc-q-${i}`} role="option" aria-selected={i === at} data-i={i}>
                  <button type="button" onMouseEnter={() => setAt(i)} onClick={() => onPick(p)} className={`flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-start text-[13px] ${i === at ? "bg-[var(--ldc-active)]" : ""}`}>
                    <Icon name="file" className="s14 shrink-0 opacity-70" />
                    <span className="shrink-0">{p.slice(s + 1)}</span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--ldc-muted)]">{s > 0 ? p.slice(0, s) : ""}</span>
                  </button>
                </li>
              );
            })
          )}
        </ul>
        {files?.truncated && <p className="border-t border-[var(--ldc-border)] px-3 py-1 text-[11px] text-[var(--ldc-muted)]">{t("code.listCut", { n: files.files.length })}</p>}
      </div>
    </div>
  );
}
