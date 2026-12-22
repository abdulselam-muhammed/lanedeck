"use client";
// The Agents board's hidden, archived and deleted sessions (src/lib/sessionHide.mjs decides which are off): the "Show archived
// (N)" toggle, a session card's badge ("Archived in Claude Desktop" / "Deleted in Claude Desktop" / "Hidden in lanedeck") and
// its "..." menu with "Hide this session" / "Show this session again" and "Remove from lanedeck" (after a confirm). Hiding and
// removing write lanedeck's own lists (POST /api/agents/hidden and /api/agents/removed, CSRF); Claude's transcripts and
// Desktop's records are never touched. The agents page provides the state (SessionHideProvider); without it these render
// nothing.
import React, { createContext, useContext, useState } from "react";
import { RowMenu, type MenuItem } from "@/components/git/RowMenu";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { useConfirm } from "@/components/ui/dialog/DialogProvider";
import type { SessionMark } from "@/lib/sessionHide.mjs";

export type SessionHideApi = {
  /** Every archived or hidden session (shown or not). */
  marks: Map<string, SessionMark>;
  /** How many sessions the board leaves off. */
  count: number;
  show: boolean;
  setShow: (v: boolean) => void;
  /** Hide a session with its subagents, or show it again. */
  change: (action: "hide" | "unhide", sid: string, name: string) => void;
  /** Remove a session from lanedeck (Settings -> "Removed sessions" restores it). */
  remove: (sid: string, name: string) => void;
};
const Ctx = createContext<SessionHideApi | null>(null);
export const SessionHideProvider = Ctx.Provider;
/** The mark of a session card (null: not archived, deleted or hidden). */
export const useSessionMark = (sid: string) => useContext(Ctx)?.marks.get(sid) ?? null;

/** "Show archived (N)": only when something is left off (or while it is on). */
export function ShowArchivedToggle() {
  const h = useContext(Ctx);
  const t = useT();
  if (!h || (!h.count && !h.show)) return null;
  return (
    <button type="button" aria-pressed={h.show} onClick={() => h.setShow(!h.show)} title={t("hide.showArchivedTip")}
      className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-theme-xs font-medium ${h.show ? "border-brand-500 text-brand-700 dark:text-brand-300" : "border-line text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-white/5"}`}>
      <Icon name={h.show ? "eye" : "archive"} className="s14" />
      {t("hide.showArchived", { n: h.count })}
    </button>
  );
}

/** The badge of a shown archived, deleted or hidden session. */
export function SessionBadge({ sid }: { sid: string }) {
  const t = useT();
  const m = useSessionMark(sid);
  if (!m) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-strip px-1.5 text-[11px] font-medium text-gray-600 dark:text-gray-300">
      <Icon name={m.archived ? "archive" : m.deleted ? "trash" : "eye-off"} className="s12" />
      {t(m.archived ? "hide.badge.archived" : m.deleted ? "hide.badge.deleted" : "hide.badge.hidden")}
    </span>
  );
}

/** A session card's "..." menu: hide it (lanedeck only) or show it again, and remove it from lanedeck (after a confirm). */
export function SessionMenu({ sid, name }: { sid: string; name: string }) {
  const h = useContext(Ctx);
  const t = useT();
  const confirm = useConfirm();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  if (!h) return null;
  const m = h.marks.get(sid);
  const remove = async () => {
    const ok = await confirm({ title: t("hide.removeTitle", { name }), body: t("hide.removeBody"), confirmLabel: t("hide.removeDo"), tone: "danger", icon: "trash" });
    if (ok) h.remove(sid, name);
  };
  const items: MenuItem[] = [m?.hidden
    ? { label: t("hide.unhide"), icon: "eye", onSelect: () => h.change("unhide", sid, name) }
    : { label: t("hide.hide"), icon: "eye-off", onSelect: () => h.change("hide", sid, name) },
  { label: t("hide.remove"), icon: "trash", danger: true, onSelect: () => void remove() }];
  const open = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const rtl = document.documentElement.dir === "rtl";
    setAt({ x: rtl ? r.left : r.right - 280, y: r.bottom + 4 });
  };
  return (
    <>
      <button type="button" onClick={open} aria-haspopup="menu" aria-expanded={!!at} aria-label={t("hide.menu", { name })} title={t("hide.menuButton")}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-white/5 dark:hover:text-white">
        <Icon name="more-v" className="s16" />
      </button>
      {at && (
        <RowMenu x={at.x} y={at.y} label={t("hide.menu", { name })} head={name} onClose={() => setAt(null)}
          note={m?.archived ? t("hide.archivedNote") : m?.deleted ? t("hide.deletedNote") : null} items={items} />
      )}
    </>
  );
}
