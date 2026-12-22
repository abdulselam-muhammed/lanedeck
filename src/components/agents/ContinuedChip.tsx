"use client";
// The "Continued in <name>" chip of a main session that was continued in a new one (the old -> new link of the one-click
// "New session", server/session/oneclick.mjs). It opens a small menu: "Open <name>" (the new session in Claude Desktop, the
// open step only) and "Not continued (undo)" (the link is kept as history with `undoneAt`, and the chip goes). A new session
// archived (or deleted) in Desktop shows muted, "Continued in <name> (archived)" (the tag never truncates): lanedeck never undoes
// a link by itself.
import React, { useState } from "react";
import { RowMenu, type MenuItem } from "@/components/git/RowMenu";
import { Icon } from "@/components/inbox/IconSprite";
import { useInbox } from "@/components/inbox/InboxContext";
import { useT } from "@/context/ConfigContext";
import { NewSessionError, openLinked, undoLink, type SessionLink } from "@/lib/newSession";

export function ContinuedChip({ pid, link }: { pid: string; link: SessionLink }) {
  const t = useT();
  const { toast } = useInbox();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const name = link.name;
  const deleted = !link.archived && !!link.deleted;
  const archived = !!link.archived || deleted;
  const open = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const rtl = document.documentElement.dir === "rtl";
    setAt({ x: rtl ? r.right - 280 : r.left, y: r.bottom + 4 });
  };
  const items: MenuItem[] = [
    ...(link.to ? [{
      label: t("link.open", { name }), icon: "external",
      onSelect: () => {
        openLinked(pid, link.from)
          .then((r) => toast(t(r.maybeOpen ? "link.maybeOpen" : "link.opening", { name }), "", "done"))
          .catch((e) => toast(t("link.openFailed", { name }), e instanceof NewSessionError && e.code === "no_desktop" ? t("link.noDesktop") : e instanceof NewSessionError ? e.detail || e.code : ""));
      },
    }] : []),
    { label: t("link.undo"), icon: "x", onSelect: () => { undoLink(pid, link.from).catch((e) => toast(t("link.undoFailed"), e instanceof NewSessionError ? e.code : "")); } },
  ];
  return (
    <>
      <button type="button" onClick={open} aria-haspopup="menu" aria-expanded={!!at} dir="auto"
        title={deleted ? t("link.deletedTitle", { name }) : archived ? t("link.archivedTitle", { name }) : t("ns.one.continuedTitle", { name })}
        className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-theme-xs font-medium ${archived ? "bg-strip text-gray-500 dark:text-gray-400" : "bg-success-500/10 text-success-800 dark:text-success-200"} hover:brightness-95`}>
        <Icon name={deleted ? "trash" : archived ? "archive" : "corner"} className={`s14 shrink-0 ${archived ? "" : "rtl:-scale-x-100"}`} />
        <span className="truncate">{t("ns.one.continuedIn", { name })}</span>
        {archived && <span className="shrink-0">({t(deleted ? "link.deletedTag" : "link.archivedTag")})</span>}
        <Icon name="chevron-down" className="s12 shrink-0" />
      </button>
      {at && <RowMenu x={at.x} y={at.y} label={t("link.menu", { name })} head={name} onClose={() => setAt(null)} items={items} />}
    </>
  );
}
