"use client";
// "New issue": the in-app dialog (the app's Modal, never window.prompt) with a title, a description and optional labels. It checks
// the same limits as the server (server/issues/logic.mjs validateCreate), shows the server's answer in plain words (a token
// without write access gets the exact command to fix it) and hands the created issue back to the page.
import React, { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { issuesApi, type ApiError, type Issue, type Label } from "@/lib/issues/api";
import { ErrorNote, LabelChip } from "./IssuesParts";

const MAX = { title: 256, body: 12000, labels: 10 };
const inputCls = "w-full rounded-lg border border-line bg-transparent px-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100";

export default function NewIssueModal({ pid, repo, open, labels, onClose, onCreated }: { pid: string; repo: string | null; open: boolean; labels: Label[]; onClose: () => void; onCreated: (i: Issue) => void }) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) { setErr(null); setTimeout(() => first.current?.focus(), 30); }
  }, [open]);

  const close = () => { if (!busy) onClose(); };
  const toggle = (n: string) => setPicked((p) => (p.includes(n) ? p.filter((x) => x !== n) : p.length < MAX.labels ? [...p, n] : p));
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!title.trim()) return setErr({ code: "title-required", text: "" });
    setBusy(true);
    setErr(null);
    const r = await issuesApi(pid).create({ title, body, labels: picked });
    setBusy(false);
    if (!r.ok) return setErr(r.error);
    setTitle(""); setBody(""); setPicked([]);
    onCreated(r.data.issue);
  };

  return (
    <Modal isOpen={open} onClose={close} showCloseButton={false} className="m-3 max-w-[560px] p-4 sm:m-4 sm:p-6">
      <form onSubmit={submit} aria-labelledby="new-issue-title" className="grid gap-3">
        <div className="flex items-start justify-between gap-3">
          <h2 id="new-issue-title" className="text-lg font-semibold text-gray-800 dark:text-white/90">{t("issues.new.title")}</h2>
          <button type="button" onClick={close} aria-label={t("issues.detail.close")} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-gray-600 hover:border-brand-500 dark:text-gray-300">
            <Icon name="x" className="s14" />
          </button>
        </div>
        {repo && <p className="text-theme-xs text-muted">{t("issues.new.help", { repo })}</p>}
        {err && <ErrorNote error={err} />}

        <label className="grid gap-1">
          <span className="flex items-baseline justify-between text-theme-xs font-medium text-gray-500 dark:text-gray-400">
            {t("issues.new.titleLabel")}
            <span className="tnum text-muted">{t("issues.new.count", { n: title.length, max: MAX.title })}</span>
          </span>
          <input ref={first} dir="auto" value={title} maxLength={MAX.title} onChange={(e) => setTitle(e.target.value)} placeholder={t("issues.new.titlePh")} className={`${inputCls} h-9`} />
        </label>

        <label className="grid gap-1">
          <span className="flex items-baseline justify-between text-theme-xs font-medium text-gray-500 dark:text-gray-400">
            {t("issues.new.bodyLabel")}
            <span className="tnum text-muted">{t("issues.new.count", { n: body.length, max: MAX.body })}</span>
          </span>
          <textarea dir="auto" value={body} maxLength={MAX.body} onChange={(e) => setBody(e.target.value)} placeholder={t("issues.new.bodyPh")} rows={8} className={`${inputCls} resize-y py-2 leading-6`} />
        </label>

        <fieldset className="grid gap-1.5">
          <legend className="mb-1 text-theme-xs font-medium text-gray-500 dark:text-gray-400">{t("issues.new.labelsLabel")}</legend>
          {labels.length ? (
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
              {labels.map((l) => (
                <button key={l.name} type="button" aria-pressed={picked.includes(l.name)} onClick={() => toggle(l.name)} className={`rounded-full ${picked.includes(l.name) ? "ring-2 ring-brand-500" : "opacity-80 hover:opacity-100"}`}>
                  <LabelChip l={l} />
                </button>
              ))}
            </div>
          ) : (
            <p className="text-theme-xs text-muted">{t("issues.new.noLabels")}</p>
          )}
        </fieldset>

        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>{t("issues.new.cancel")}</button>
          <button type="submit" className="btn btn-solid" disabled={busy || !title.trim()}>
            {busy ? t("issues.new.creating") : t("issues.new.create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
