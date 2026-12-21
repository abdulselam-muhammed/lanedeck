"use client";
// Small pieces of the Projects page shared by the board, the table and the dialogs: option colors, the item type/state icon,
// the plain-words error (a missing token scope shows the exact command in the FixNote), avatars and a confirm dialog.
import React from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { AuthorAvatar } from "@/components/git/AuthorAvatar";
import { FixNote } from "@/components/notify/GhParts";
import { Modal } from "@/components/ui/modal";
import { useT } from "@/context/ConfigContext";
import type { ApiError, Item } from "@/lib/projects/api";

/** GitHub's option colors as a dot (the same hues GitHub's own boards use). */
const DOT: Record<string, string> = { GRAY: "#8b949e", BLUE: "#388bfd", GREEN: "#3fb950", YELLOW: "#d29922", ORANGE: "#db6d28", RED: "#f85149", PINK: "#db61a2", PURPLE: "#a371f7" };
export const dotColor = (c: string) => DOT[c] ?? DOT.GRAY;
export const ColorDot = ({ color }: { color: string }) => <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: dotColor(color) }} />;

/** The type and state of a card as one icon: an issue (open / closed), a pull request (open / merged / closed / draft) or a draft issue. */
export function ItemIcon({ item, className = "s16" }: { item: Pick<Item, "type" | "state">; className?: string }) {
  const t = useT();
  const pr = item.type === "PULL_REQUEST";
  const kind = item.type === "DRAFT_ISSUE" ? t("gp.type.draft") : pr ? t("gp.type.pr") : t("gp.type.issue");
  const st = item.state ? t(`gp.state.${item.state}`) : "";
  const [name, tone] =
    item.type === "DRAFT_ISSUE" || item.state === "draft" ? ["circle", "text-muted"]
    : pr ? ["git-pull-request", item.state === "open" ? "text-success-600 dark:text-success-400" : item.state === "merged" ? "text-violet-600 dark:text-violet-400" : "text-error-600 dark:text-error-400"]
    : item.state === "open" ? ["circle-dot", "text-success-600 dark:text-success-400"]
    : ["circle-check", "text-violet-600 dark:text-violet-400"];
  const label = st ? `${kind}, ${st}` : kind;
  return (
    <span role="img" aria-label={label} title={label} className={`inline-flex shrink-0 ${tone}`}>
      <Icon name={name} className={className} />
    </span>
  );
}

/** "repo #12" (or nothing for a draft). */
export const refOf = (i: Pick<Item, "repo" | "number">) => (i.number ? `${i.repo ?? ""} #${i.number}`.trim() : "");

export function Avatars({ people, size = 20, max = 3 }: { people: Item["assignees"]; size?: number; max?: number }) {
  if (!people.length) return null;
  return (
    <span className="inline-flex items-center -space-x-1.5 rtl:space-x-reverse" dir="ltr">
      {people.slice(0, max).map((a) => (
        <AuthorAvatar key={a.login} name={a.login} title={a.login} av={{ url: a.avatar, login: a.login, name: a.login, bot: /\[bot\]$/.test(a.login) }} size={size} className="ring-2 ring-white dark:ring-gray-900" />
      ))}
      {people.length > max && <span className="ps-2 text-theme-xs text-muted">+{people.length - max}</span>}
    </span>
  );
}

const TERMINAL: Record<string, string> = { auth: "gh auth login -h github.com" };

/** Why GitHub could not be read or written, in plain words; a problem fixed in a terminal shows the exact command. */
export function ProjectsError({ error }: { error: ApiError }) {
  const t = useT();
  if (error.code === "aborted") return null;
  const key = `gp.err.${error.code}`;
  const text = t(key);
  const known = text !== key;
  const cmd = error.code === "scope" ? error.fix || "gh auth refresh -s project,read:project" : TERMINAL[error.code];
  if (cmd) return <FixNote data-code={error.code} text={text} run={t("gp.err.scope.run")} cmd={cmd} hint={null} />;
  const warn = ["budget", "network", "ratelimit", "failed", "unreachable", "too-fast", "link-failed"].includes(error.code);
  return (
    <div role="alert" data-code={error.code} className={`mb-3 flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-theme-sm ${warn ? "border-warning-500/30 bg-warning-500/10 text-warning-800 dark:text-warning-200" : "border-error-500/30 bg-error-500/10 text-error-700 dark:text-error-300"}`}>
      <Icon name="alert" className="s16 mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{known ? text : error.text || t("gp.err.failed")}</span>
    </div>
  );
}

/** The plain-words text of an error code (for toasts). */
export const errText = (t: (k: string) => string, e: ApiError) => { const k = `gp.err.${e.code}`; const s = t(k); return s !== k ? s : e.text || t("gp.err.failed"); };

/** An in-app confirm (never window.confirm): what will happen on GitHub, then Confirm or Cancel. */
export function ConfirmDialog({ open, title, body, confirm, busy, onConfirm, onClose }: { open: boolean; title: string; body: React.ReactNode; confirm: string; busy?: boolean; onConfirm: () => void; onClose: () => void }) {
  const t = useT();
  return (
    <Modal isOpen={open} onClose={onClose} showCloseButton={false} className="m-3 max-w-[460px] p-4 sm:m-4 sm:p-6">
      <div role="alertdialog" aria-labelledby="gp-confirm-title" aria-describedby="gp-confirm-body" className="grid gap-3">
        <h2 id="gp-confirm-title" className="text-lg font-semibold text-gray-800 dark:text-white/90">{title}</h2>
        <p id="gp-confirm-body" className="text-theme-sm text-gray-600 dark:text-gray-300">{body}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>{t("gp.cancel")}</button>
          <button type="button" className="btn btn-solid" onClick={onConfirm} disabled={busy} autoFocus>{confirm}</button>
        </div>
      </div>
    </Modal>
  );
}
