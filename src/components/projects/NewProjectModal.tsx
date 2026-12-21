"use client";
// "New project": a title, then a plain statement of exactly what will be created on GitHub (owner, link to the repo, the default Status
// field), and only then the confirm button. The server validates the same limits (server/projects/logic.mjs validateCreate).
import React, { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { projectsApi, type ApiError, type ProjectRow } from "@/lib/projects/api";
import { ProjectsError } from "./ProjectsParts";

const MAX = 256;
const inputCls = "h-9 w-full rounded-lg border border-line bg-transparent px-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100";

export default function NewProjectModal({ pid, repo, owner, open, onClose, onCreated }: { pid: string; repo: string | null; owner: { login: string; type: string } | null; open: boolean; onClose: () => void; onCreated: (p: ProjectRow | null, err: ApiError | null) => void }) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) { setErr(null); setTimeout(() => first.current?.focus(), 30); }
  }, [open]);

  const close = () => { if (!busy) onClose(); };
  const clean = title.trim();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!clean) return setErr({ code: "title-required", text: "" });
    setBusy(true);
    setErr(null);
    const r = await projectsApi(pid).create(clean);
    setBusy(false);
    if (!r.ok) {
      // Created but not linked: the page reloads the list and says so.
      if (r.error.code === "link-failed") { setTitle(""); return onCreated(null, r.error); }
      return setErr(r.error);
    }
    setTitle("");
    onCreated(r.data.project, null);
  };

  return (
    <Modal isOpen={open} onClose={close} showCloseButton={false} className="m-3 max-w-[520px] p-4 sm:m-4 sm:p-6">
      <form onSubmit={submit} aria-labelledby="gp-new-title" className="grid gap-3">
        <div className="flex items-start justify-between gap-3">
          <h2 id="gp-new-title" className="text-lg font-semibold text-gray-800 dark:text-white/90">{t("gp.new.title")}</h2>
          <button type="button" onClick={close} aria-label={t("gp.close")} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-gray-600 hover:border-brand-500 dark:text-gray-300">
            <Icon name="x" className="s14" />
          </button>
        </div>
        {err && <ProjectsError error={err} />}
        <label className="grid gap-1">
          <span className="flex items-baseline justify-between text-theme-xs font-medium text-gray-500 dark:text-gray-400">
            {t("gp.new.titleLabel")}
            <span className="tnum text-muted">{t("gp.new.count", { n: title.length, max: MAX })}</span>
          </span>
          <input ref={first} dir="auto" value={title} maxLength={MAX} onChange={(e) => setTitle(e.target.value)} placeholder={t("gp.new.titlePh")} className={inputCls} />
        </label>
        <p dir="auto" className="rounded-lg bg-strip px-3 py-2 text-theme-xs text-gray-700 dark:text-gray-200" aria-live="polite">
          {clean && owner && repo ? t("gp.new.will", { title: clean, owner: owner.login, type: t(owner.type === "Organization" ? "gp.new.org" : "gp.new.user"), repo }) : t("gp.new.willEmpty")}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>{t("gp.cancel")}</button>
          <button type="submit" className="btn btn-solid" disabled={busy || !clean || !owner}>{busy ? t("gp.new.creating") : t("gp.new.confirm")}</button>
        </div>
      </form>
    </Modal>
  );
}
