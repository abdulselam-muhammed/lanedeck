"use client";
// "Add item" (one column of the board): an open issue or PR of THIS repo (search, or its number) or a draft title. The dialog says what
// will happen on GitHub before its confirm. The server only ever adds items of the project's own repository.
import React, { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { Hourglass } from "@/components/ui/Hourglass";
import { projectsApi, type ApiError, type Candidate } from "@/lib/projects/api";
import { NONE } from "@/lib/projects/board.mjs";
import { ProjectsError } from "./ProjectsParts";

const inputCls = "h-9 w-full rounded-lg border border-line bg-transparent px-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100";

export type AddTarget = { optionId: string; optionName: string } | null;

export default function AddItemModal({ pid, repo, projectId, projectTitle, fieldId, target, open, onClose, onAdded }: { pid: string; repo: string | null; projectId: string; projectTitle: string; fieldId: string | null; target: AddTarget; open: boolean; onClose: () => void; onAdded: (title: string, partial: boolean) => void }) {
  const t = useT();
  const [tab, setTab] = useState<"issue" | "draft">("issue");
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Candidate[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) { setErr(null); setQ(""); setFound(null); setDraft(""); setTimeout(() => first.current?.focus(), 30); }
  }, [open]);
  // Typing waits a moment before it becomes a search of the repo's open issues and PRs.
  useEffect(() => {
    if (!open || tab !== "issue" || !q.trim() || /^#?\d+$/.test(q.trim())) { setFound(null); return; }
    const ac = new AbortController();
    const h = setTimeout(async () => {
      setSearching(true);
      const r = await projectsApi(pid).search(q.trim(), ac.signal);
      if (ac.signal.aborted) return;
      setSearching(false);
      if (r.ok) { setFound(r.data.items); setErr(null); } else if (r.error.code !== "aborted") setErr(r.error);
    }, 350);
    return () => { clearTimeout(h); ac.abort(); };
  }, [q, tab, open, pid]);

  const close = () => { if (!busy) onClose(); };
  const typed = /^#?(\d{1,9})$/.exec(q.trim());
  const addNumber = async (n: number, title: string) => {
    if (busy) return;
    setBusy(true); setErr(null);
    const r = await projectsApi(pid).addIssue(projectId, n);
    await finish(r, title);
  };
  const addDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!draft.trim()) return setErr({ code: "title-required", text: "" });
    setBusy(true); setErr(null);
    await finish(await projectsApi(pid).addDraft(projectId, draft.trim()), draft.trim());
  };
  /** After an add: put the new card in the clicked column (one more mutation), then hand back to the page. */
  const finish = async (r: Awaited<ReturnType<ReturnType<typeof projectsApi>["addDraft"]>>, title: string) => {
    if (!r.ok) { setBusy(false); return setErr(r.error); }
    let partial = false;
    if (target && target.optionId !== NONE && fieldId && r.data.itemId) {
      const m = await projectsApi(pid).move(projectId, r.data.itemId, fieldId, target.optionId);
      partial = !m.ok;
    }
    setBusy(false);
    onAdded(title, partial);
  };

  const where = target && target.optionId !== NONE ? t("gp.add.inColumn", { column: target.optionName }) : "";
  const tabBtn = (v: "issue" | "draft", label: string) => (
    <button type="button" role="tab" aria-selected={tab === v} onClick={() => { setTab(v); setErr(null); }} className={`rounded-md px-2.5 py-1.5 text-theme-xs font-medium ${tab === v ? "seg-on text-gray-900 dark:text-white" : "text-gray-500 hover:text-gray-800 dark:text-gray-400"}`}>{label}</button>
  );
  return (
    <Modal isOpen={open} onClose={close} showCloseButton={false} className="m-3 max-w-[520px] p-4 sm:m-4 sm:p-6">
      <div aria-labelledby="gp-add-title" role="dialog" className="grid gap-3">
        <div className="flex items-start justify-between gap-3">
          <h2 id="gp-add-title" className="text-lg font-semibold text-gray-800 dark:text-white/90">{t("gp.add.title")}</h2>
          <button type="button" onClick={close} aria-label={t("gp.close")} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-gray-600 hover:border-brand-500 dark:text-gray-300">
            <Icon name="x" className="s14" />
          </button>
        </div>
        <p dir="auto" className="text-theme-xs text-muted">{t("gp.add.to", { project: projectTitle, column: where })}</p>
        {err && <ProjectsError error={err} />}
        <div role="tablist" className="flex w-fit gap-1 rounded-lg bg-strip p-1">{tabBtn("issue", t("gp.add.tab.issue"))}{tabBtn("draft", t("gp.add.tab.draft"))}</div>
        {tab === "issue" ? (
          <div className="grid gap-2">
            <input ref={first} type="search" dir="auto" value={q} maxLength={120} onChange={(e) => setQ(e.target.value)} aria-label={t("gp.add.search", { repo: repo ?? "" })} placeholder={t("gp.add.search", { repo: repo ?? "" })} className={inputCls} />
            {typed && (
              <button type="button" className="btn btn-solid justify-self-start" disabled={busy} onClick={() => addNumber(Number(typed[1]), `#${typed[1]}`)}>{busy ? t("gp.add.adding") : t("gp.add.byNumber", { n: typed[1] })}</button>
            )}
            {searching && <Hourglass bare size={20} />}
            {found && (
              found.length ? (
                <ul className="grid max-h-64 gap-1 overflow-y-auto">
                  {found.map((c) => (
                    <li key={c.number}>
                      <button type="button" disabled={busy} onClick={() => addNumber(c.number, c.title)} className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-start text-theme-sm hover:border-brand-500 disabled:opacity-50">
                        <Icon name={c.isPr ? "git-pull-request" : "circle-dot"} className="s16 shrink-0 text-success-600 dark:text-success-400" />
                        <span className="mono shrink-0 text-theme-xs text-muted" dir="ltr">#{c.number}</span>
                        <span dir="auto" className="min-w-0 flex-1 truncate">{c.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-theme-xs text-muted">{t("gp.add.noResults")}</p>
            )}
          </div>
        ) : (
          <form onSubmit={addDraft} className="grid gap-2">
            <label className="grid gap-1">
              <span className="text-theme-xs font-medium text-gray-500 dark:text-gray-400">{t("gp.add.draftLabel")}</span>
              <input dir="auto" value={draft} maxLength={256} onChange={(e) => setDraft(e.target.value)} placeholder={t("gp.add.draftPh")} className={inputCls} />
            </label>
            <p className="text-theme-xs text-muted">{t("gp.add.draftNote")}</p>
            <button type="submit" className="btn btn-solid justify-self-end" disabled={busy || !draft.trim()}>{busy ? t("gp.add.adding") : t("gp.add.confirm")}</button>
          </form>
        )}
      </div>
    </Modal>
  );
}
