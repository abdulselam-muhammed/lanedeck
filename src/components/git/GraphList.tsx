"use client";
// The centre of the Git graph: a windowed list (only the rows in view are in the DOM; fixed row height) of the WIP row and the commits,
// each with its SVG lane cell, ref badges, subject, author, date and short sha. Calls onNeedMore when the end is near.
// A right-click on a commit row, or its "..." button (touch), asks for the row's action menu (onMenu).
// Each commit node is the round photo of its author on the lane (the lane colour is the line and a ring around the photo; initials when no
// photo is known); a merge commit stays a small hollow dot. The photos come from /git/avatars (src/lib/git/avatars.ts).
// The list is always drawn left to right (dir="ltr"), also in an RTL interface: a graph has no reading direction.
// `compact` (the History section of the source control panel): no author / date columns, at most two ref badges, no minimum width.
import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { RelTime } from "@/components/common/RelTime";
import { useT } from "@/context/ConfigContext";
import { AuthorAvatar } from "@/components/git/AuthorAvatar";
import { useProject } from "@/context/ConfigContext";
import { useAvatars } from "@/lib/git/avatars";
import { LANE_W, MAX_LANE_PX, NODE_D, ROW_H, edgePath, laneColor, laneX, shortRemote, windowOf, type Avatar, type Commit, type GitRef, type Row, type Wip } from "@/lib/git/model";

export type PrInfo = { number: number; url: string; ci: "pass" | "fail" | "run" | "none" };
export type Item = { kind: "wip"; wip: Wip; lane: number } | { kind: "commit"; c: Commit; row: Row | null; agent: boolean };

const CI_DOT: Record<PrInfo["ci"], string> = { pass: "bg-success-500", fail: "bg-error-500", run: "bg-brand-500 breathe", none: "bg-gray-400" };

function RefBadge({ r, pr, agent }: { r: GitRef; pr?: PrInfo; agent: boolean }) {
  const t = useT();
  const base = "inline-flex max-w-[180px] shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] leading-[18px] font-medium";
  let tone = "border-brand-500/40 bg-brand-500/10 text-brand-700 dark:text-brand-300";
  if (r.kind === "remote") tone = "border-gray-400/40 bg-gray-500/10 text-gray-600 dark:text-gray-300";
  if (r.kind === "tag") tone = "border-warning-500/40 bg-warning-500/10 text-warning-700 dark:text-warning-300";
  if (r.current) tone = "border-brand-600 bg-brand-600 text-white";
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span className={`${base} ${tone}`} title={r.current ? t("git.current") : r.name}>
        <Icon name={r.kind === "tag" ? "tag" : "git-branch"} className="s12 shrink-0" />
        <span className="truncate">{r.name}</span>
        {agent && <Icon name="bot" className="s12 shrink-0" />}
      </span>
      {pr && (
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          title={t("git.pr.open", { n: pr.number })}
          className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-card px-1.5 text-[11px] leading-[18px] font-medium text-gray-700 hover:border-brand-400 dark:text-gray-300"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${CI_DOT[pr.ci]}`} />
          {t("git.pr", { n: pr.number })}
        </a>
      )}
    </span>
  );
}

/** The lane cell of one row: the lines passing, the author photo (a small hollow dot for a merge), the lines to the parents. `plain`: only the photo (a filtered list has no continuous lines). */
function Lanes({ row, width, c, av, agent, plain }: { row: Row; width: number; c: Commit; av?: Avatar; agent: boolean; plain: boolean }) {
  const col = laneColor(row.color);
  const merge = c.parents.length > 1;
  const x = laneX(plain ? 0 : row.lane);
  const who = [c.author, av?.login ? "@" + av.login : "", c.date.slice(0, 10)].filter(Boolean).join(" · ");
  return (
    <div className="relative shrink-0" style={{ width, height: ROW_H }}>
      <svg width={width} height={ROW_H} className="absolute inset-0" aria-hidden="true">
        {!plain &&
          row.edges.map((e, i) => {
            const d = edgePath(e, row.lane);
            return d ? <path key={i} d={d} fill="none" stroke={laneColor(e.color)} strokeWidth={2} strokeLinecap="round" /> : null;
          })}
        {!plain && row.incoming && <path d={`M${laneX(row.lane)} 0V${ROW_H / 2}`} stroke={col} strokeWidth={2} fill="none" />}
        {merge && (
          <circle cx={x} cy={ROW_H / 2} r={4} fill="var(--color-card, #fff)" stroke={col} strokeWidth={2} pointerEvents="all">
            <title>{who}</title>
          </circle>
        )}
      </svg>
      {!merge && <AuthorAvatar name={c.author} av={av} size={NODE_D} ring={col} agent={agent} className="absolute" style={{ left: x - NODE_D / 2, top: (ROW_H - NODE_D) / 2 }} title={who} />}
    </div>
  );
}

type OnMenu = (c: Commit, x: number, y: number) => void;

const CommitRow = memo(function CommitRow({ it, top, width, selected, prs, plain, compact, av, onSelect, onMenu }: { it: Extract<Item, { kind: "commit" }>; av?: Avatar; top: number; width: number; selected: boolean; prs: Map<string, PrInfo>; plain: boolean; compact: boolean; onSelect: (sha: string) => void; onMenu?: OnMenu }) {
  const t = useT();
  const { c, row } = it;
  const shown = c.refs.slice(0, compact ? 2 : 3);
  return (
    <div
      role="option"
      aria-selected={selected}
      onClick={() => onSelect(c.sha)}
      onContextMenu={
        onMenu
          ? (e) => {
              e.preventDefault();
              onMenu(c, e.clientX, e.clientY);
            }
          : undefined
      }
      style={{ top, height: ROW_H }}
      className={`absolute inset-x-0 flex cursor-pointer items-center gap-2 border-b border-line/30 pe-3 text-theme-xs hover:bg-strip/70 ${selected ? "bg-brand-500/10" : ""}`}
    >
      {row ? <Lanes row={row} width={width} c={c} av={av} agent={it.agent} plain={plain} /> : <span style={{ width }} className="shrink-0" />}
      {shown.map((r) => (
        <RefBadge key={r.kind + r.name} r={r} pr={r.kind === "local" || r.kind === "remote" ? prs.get(r.kind === "remote" ? shortRemote(r.name) : r.name) : undefined} agent={it.agent && r.kind === "local"} />
      ))}
      {c.refs.length > shown.length && <span className="shrink-0 text-[11px] text-muted">+{c.refs.length - shown.length}</span>}
      <span dir="auto" className={`min-w-0 flex-1 truncate ${selected ? "font-semibold text-gray-900 dark:text-white" : "text-gray-800 dark:text-gray-200"}`} title={c.subject}>
        {c.subject}
      </span>
      {!compact && (
        <>
          <span className="hidden w-24 shrink-0 truncate text-muted 2xl:block" title={c.email}>
            {c.author}
          </span>
          <span className="hidden w-16 shrink-0 text-end text-muted xl:block">
            <RelTime at={Date.parse(c.date)} />
          </span>
        </>
      )}
      <span className="mono w-14 shrink-0 text-end text-[11px] text-muted">{c.sha.slice(0, 7)}</span>
      {onMenu && (
        <button
          type="button"
          aria-label={t("git.act.menu.for", { sha: c.sha.slice(0, 7) })}
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onMenu(c, r.left, r.bottom + 2);
          }}
          className="-me-1.5 grid h-6 w-6 shrink-0 place-items-center rounded-md text-gray-400 hover:bg-strip hover:text-gray-700 dark:hover:text-gray-200"
        >
          <Icon name="more-v" className="s14" />
        </button>
      )}
    </div>
  );
});

function WipRow({ it, top, width, selected, onSelect }: { it: Extract<Item, { kind: "wip" }>; top: number; width: number; selected: boolean; onSelect: (sha: string) => void }) {
  const t = useT();
  const w = it.wip;
  const total = w.staged + w.unstaged + w.untracked + w.conflicted;
  const x = laneX(it.lane);
  return (
    <div role="option" aria-selected={selected} onClick={() => onSelect("WIP")} style={{ top, height: ROW_H }} className={`absolute inset-x-0 flex cursor-pointer items-center gap-2 border-b border-line/30 pe-3 text-theme-xs hover:bg-strip/70 ${selected ? "bg-brand-500/10" : ""}`}>
      <svg width={width} height={ROW_H} className="shrink-0" aria-hidden="true">
        <path d={`M${x} ${ROW_H / 2}V${ROW_H}`} stroke="currentColor" className="text-gray-400" strokeWidth={2} strokeDasharray="3 3" fill="none" />
        <circle cx={x} cy={ROW_H / 2} r={5} fill="none" stroke="currentColor" className="text-gray-400" strokeWidth={2} strokeDasharray="3 2" />
      </svg>
      <span className="font-semibold text-gray-800 dark:text-gray-200">{t("git.wip")}</span>
      <span className="min-w-0 flex-1 truncate text-muted">
        {total === 0 ? t("git.wip.clean") : t("git.wip.counts", { staged: w.staged, unstaged: w.unstaged })}
        {w.untracked > 0 && ` · ${t("git.wip.untracked", { n: w.untracked })}`}
        {w.conflicted > 0 && <span className="text-error-600 dark:text-error-400"> · {t("git.wip.conflicted", { n: w.conflicted })}</span>}
      </span>
    </div>
  );
}

export function GraphList({ items, maxLanes, selected, prs, plain, compact = false, hasMore, loading, onSelect, onNeedMore, scrollToSha, onMenu }: { items: Item[]; maxLanes: number; selected: string | null; prs: Map<string, PrInfo>; plain: boolean; compact?: boolean; hasMore: boolean; loading: boolean; onSelect: (sha: string) => void; onNeedMore: () => void; scrollToSha: { sha: string; n: number } | null; onMenu?: OnMenu }) {
  const ref = useRef<HTMLDivElement>(null);
  const pid = useProject().id;
  const avatarOf = useAvatars(pid, items.flatMap((x) => (x.kind === "commit" ? [{ sha: x.c.sha, email: x.c.email }] : [])));
  const [top, setTop] = useState(0);
  const [h, setH] = useState(600);
  const raf = useRef(0);
  const width = plain ? LANE_W : Math.min(Math.max(maxLanes, 1) * LANE_W + 4, MAX_LANE_PX);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setH(el.clientHeight);
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onScroll = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      if (ref.current) setTop(ref.current.scrollTop);
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  const [from, to] = windowOf(top, h, items.length);
  useEffect(() => {
    if (hasMore && !loading && to >= items.length - 25) onNeedMore();
  }, [to, items.length, hasMore, loading, onNeedMore]);
  // scroll a commit into view (a parent was clicked, or a search found it)
  useEffect(() => {
    if (!scrollToSha || !ref.current) return;
    const i = items.findIndex((x) => (x.kind === "wip" ? "WIP" : x.c.sha) === scrollToSha.sha);
    if (i < 0) return;
    const el = ref.current;
    if (i * ROW_H < el.scrollTop || (i + 1) * ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, i * ROW_H - el.clientHeight / 2);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new request (n) scrolls
  }, [scrollToSha?.n]);
  const move = (d: number) => {
    const i = items.findIndex((x) => (x.kind === "wip" ? "WIP" : x.c.sha) === selected);
    const n = items[Math.min(items.length - 1, Math.max(0, i < 0 ? 0 : i + d))];
    if (n) onSelect(n.kind === "wip" ? "WIP" : n.c.sha);
  };
  return (
    <div
      ref={ref}
      dir="ltr"
      role="listbox"
      tabIndex={0}
      onScroll={onScroll}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          move(e.key === "ArrowDown" ? 1 : -1);
        }
      }}
      className="min-h-0 flex-1 overflow-auto outline-none"
    >
      <div style={{ height: items.length * ROW_H, minWidth: compact ? 0 : 420 }} className="relative">
        {items.slice(from, to).map((it, k) => {
          const i = from + k;
          return it.kind === "wip" ? (
            <WipRow key="wip" it={it} top={i * ROW_H} width={width} selected={selected === "WIP"} onSelect={onSelect} />
          ) : (
            <CommitRow key={it.c.sha} it={it} top={i * ROW_H} width={width} selected={selected === it.c.sha} prs={prs} plain={plain} compact={compact} av={avatarOf(it.c.email)} onSelect={onSelect} onMenu={onMenu} />
          );
        })}
      </div>
      {loading && <p className="px-3 py-2 text-theme-xs text-muted">{items.length ? "…" : null}</p>}
    </div>
  );
}
