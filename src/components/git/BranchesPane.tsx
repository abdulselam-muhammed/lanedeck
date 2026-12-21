"use client";
// The left pane of the Git graph: local branches, remote branches and tags, each section collapsible, with a filter box, the current
// branch marked, ahead/behind counters and a bot chip on the branches an agent worked on. A click shows only that branch in the graph;
// a right-click or the row's "..." button opens its action menu (onMenu, the same menu as a graph row).
import React, { useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { CountBadge } from "@/components/inbox/bits";
import { useT } from "@/context/ConfigContext";
import { useProject } from "@/context/ConfigContext";
import { AuthorAvatar } from "@/components/git/AuthorAvatar";
import { useAvatars } from "@/lib/git/avatars";
import type { Avatar, BranchInfo, Branches } from "@/lib/git/model";

export type BranchMenu = (b: BranchInfo, kind: "local" | "remote" | "tag", x: number, y: number) => void;

function Item({ b, kind, active, av, onPick, onMenu }: { b: BranchInfo; av?: Avatar; kind: "local" | "remote" | "tag"; active: boolean; onPick: () => void; onMenu?: BranchMenu }) {
  const t = useT();
  const agents = b.agents ?? [];
  return (
    <li className="flex items-center">
      <button
        type="button"
        onClick={onPick}
        onContextMenu={
          onMenu
            ? (e) => {
                e.preventDefault();
                onMenu(b, kind, e.clientX, e.clientY);
              }
            : undefined
        }
        title={t("git.pickBranch")}
        aria-pressed={active}
        className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-start text-theme-xs transition hover:bg-strip ${active ? "bg-brand-500/10 text-brand-700 dark:text-brand-300" : "text-gray-700 dark:text-gray-300"}`}
      >
        <Icon name={kind === "tag" ? "tag" : "git-branch"} className="s14 shrink-0 text-gray-400" />
        <span dir="ltr" className={`mono min-w-0 flex-1 truncate text-start ${b.current ? "font-bold text-gray-900 dark:text-white" : ""}`}>
          {b.name}
        </span>
        {b.current && (
          <span title={t("git.current")} className="shrink-0 rounded-full bg-brand-500 px-1.5 text-[10px] leading-4 font-semibold text-white">
            HEAD
          </span>
        )}
        {kind === "local" && b.author && <AuthorAvatar name={b.author} av={av} size={16} title={t("git.branch.last", { name: b.author })} />}
        {agents.length > 0 && (
          <span title={agents.map((a) => a.title).join(", ")} className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/15 px-1.5 text-[10px] leading-4 font-semibold text-violet-600 dark:text-violet-300">
            <Icon name="bot" className="s12" />
            {agents.length > 1 ? agents.length : ""}
          </span>
        )}
        {(b.ahead ?? 0) > 0 && (
          <span dir="ltr" title={t("git.ahead", { n: b.ahead ?? 0 })} className="mono shrink-0 text-[10px] text-success-600 dark:text-success-400">
            ↑{b.ahead}
          </span>
        )}
        {(b.behind ?? 0) > 0 && (
          <span dir="ltr" title={t("git.behind", { n: b.behind ?? 0 })} className="mono shrink-0 text-[10px] text-warning-600 dark:text-warning-400">
            ↓{b.behind}
          </span>
        )}
        {b.gone && (
          <span title={t("git.gone")} className="shrink-0 text-warning-600 dark:text-warning-400">
            <Icon name="alert" className="s12" />
          </span>
        )}
      </button>
      {onMenu && (
        <button
          type="button"
          aria-label={t("git.act.menu.for", { sha: b.name })}
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onMenu(b, kind, r.left, r.bottom + 2);
          }}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-gray-400 hover:bg-strip hover:text-gray-700 dark:hover:text-gray-200"
        >
          <Icon name="more-v" className="s14" />
        </button>
      )}
    </li>
  );
}

function Section({ id, title, items, kind, refName, onPick, force, onMenu, avatarOf }: { avatarOf: (email: string) => Avatar | undefined; id: string; title: string; items: BranchInfo[]; kind: "local" | "remote" | "tag"; refName: string | null; onPick: (n: string | null) => void; force: boolean; onMenu?: BranchMenu }) {
  const t = useT();
  const [open, setOpen] = useState(id === "local");
  const shown = open || force;
  return (
    <section>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={shown} className="flex w-full items-center gap-1.5 px-2 py-1.5 text-start text-[11px] font-semibold tracking-wide text-muted uppercase hover:text-gray-800 dark:hover:text-gray-200">
        <Icon name="chevron-down" className={`s12 transition ${shown ? "" : "-rotate-90 rtl:rotate-90"}`} />
        {title}
        <CountBadge>{items.length}</CountBadge>
      </button>
      {shown && (
        <ul className="m-0 list-none p-0 pb-1">
          {items.map((b) => (
            <Item key={b.name} b={b} kind={kind} active={refName === b.name} av={b.email ? avatarOf(b.email) : undefined} onPick={() => onPick(refName === b.name ? null : b.name)} onMenu={onMenu} />
          ))}
          {items.length === 0 && <li className="px-2 py-1 text-theme-xs text-muted">{t("git.noBranches")}</li>}
        </ul>
      )}
    </section>
  );
}

export function BranchesPane({ branches, refName, onPick, onMenu }: { branches: Branches | null; refName: string | null; onPick: (n: string | null) => void; onMenu?: BranchMenu }) {
  const t = useT();
  const [q, setQ] = useState("");
  const pid = useProject().id;
  const avatarOf = useAvatars(pid, (branches?.local ?? []).flatMap((b) => (b.email && b.sha ? [{ sha: b.sha, email: b.email }] : [])));
  const f = (l: BranchInfo[]) => (q ? l.filter((b) => b.name.toLowerCase().includes(q.toLowerCase())) : l);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line/60 p-2">
        <div className="relative">
          <Icon name="search" className="s14 pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("git.filterBranches")} aria-label={t("git.filterBranches")} className="h-8 w-full rounded-md border border-line/70 bg-transparent ps-7 pe-2 text-theme-xs text-gray-800 outline-none focus:border-brand-400 dark:text-gray-200" />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {!branches ? (
          <p className="px-2 py-3 text-theme-xs text-muted">{t("git.loading")}</p>
        ) : (
          <>
            <Section id="local" title={t("git.local")} items={f(branches.local)} kind="local" refName={refName} onPick={onPick} force={!!q} onMenu={onMenu} avatarOf={avatarOf} />
            <Section id="remote" title={t("git.remote")} items={f(branches.remote)} kind="remote" refName={refName} onPick={onPick} force={!!q} onMenu={onMenu} avatarOf={avatarOf} />
            <Section id="tags" title={t("git.tags")} items={f(branches.tags)} kind="tag" refName={refName} onPick={onPick} force={!!q} onMenu={onMenu} avatarOf={avatarOf} />
          </>
        )}
      </div>
    </div>
  );
}
