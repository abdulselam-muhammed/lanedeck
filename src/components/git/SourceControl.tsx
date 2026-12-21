"use client";
// The source control panel at the start of the Git page, top to bottom: the current branch and its upstream ("main → origin/main",
// ahead / behind), a banner when the upstream has new commits (Pull) or moved on the remote (Fetch), a clear line with Retry when
// the remote cannot be reached, the action row (Pull ↓N, Push ↑N, Branch, Stash, Pop with the stash count), the commit box
// (summary with a 72-character counter, description, Commit with "Commit and push" in its menu) and the changed files by area
// (Staged / Changes / Untracked / Conflicts) with Stage / Unstage on each file and for all. A click on a file shows its diff.
// Every write goes through useGitActions (src/components/git/GitActions.tsx): a confirmation with the exact commands, except stage /
// unstage, which run at once (each one undoes the other). Nothing here discards a change: there is no discard, checkout or clean.
import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { CountBadge } from "@/components/inbox/bits";
import { RelTime } from "@/components/common/RelTime";
import { useT } from "@/context/ConfigContext";
import { DiffView, StatusMark } from "@/components/git/CommitPanel";
import { RowMenu } from "@/components/git/RowMenu";
import OpenInCode from "@/components/code/OpenInCode";
import type { ActionParams, GitState, RemoteCheck, ToolbarAction } from "@/lib/git/actions";
import type { Changes, FileChange, Stash, WorkArea } from "@/lib/git/model";

/** One changed file of the working tree, in one area. */
export type WorkFile = FileChange & { area: WorkArea };
export const fileKey = (f: { area: string; path: string }) => `${f.area}:${f.path}`;

const AREAS: WorkArea[] = ["staged", "unstaged", "untracked", "conflicted"];
const SUMMARY_SOFT_MAX = 72;

type Props = {
  pid: string;
  st: GitState | null;
  changes: Changes | null;
  remote: RemoteCheck | null;
  remoteBusy: boolean;
  onRetryRemote: () => void;
  repoWhy: string | null;
  pick: (a: ToolbarAction) => void;
  quick: (p: ActionParams) => void;
  quickBusy: boolean;
  commit: (summary: string, description: string, push: boolean, after: () => void) => void;
  selected: string | null;
  onPickFile: (f: WorkFile) => void;
};

/** The commit message being written, kept for this browser tab (a reload or a visit to another page does not lose it). */
function useDraft(pid: string) {
  const key = `lanedeck.commitDraft.${pid}`;
  const [d, setD] = useState({ summary: "", description: "" });
  const loaded = useRef(false);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) setD({ summary: "", description: "", ...JSON.parse(raw) });
    } catch {
      /* storage off: start empty */
    }
    loaded.current = true;
  }, [key]);
  useEffect(() => {
    if (!loaded.current) return;
    try {
      if (d.summary || d.description) sessionStorage.setItem(key, JSON.stringify(d));
      else sessionStorage.removeItem(key);
    } catch {
      /* storage off: nothing to keep */
    }
  }, [key, d]);
  return [d, setD] as const;
}

export function SourceControl({ pid, st, changes, remote, remoteBusy, onRetryRemote, repoWhy, pick, quick, quickBusy, commit, selected, onPickFile }: Props) {
  const t = useT();
  const [draft, setDraft] = useDraft(pid);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const why = (code: string | null | undefined) => (code ? t(`git.act.why.${code}`) : null);

  const branch = st?.branch ?? null;
  const up = st?.upstream?.name ?? null;
  const files = changes?.files ?? [];
  const total = new Set(files.map((f) => f.path)).size;
  const staged = st?.dirty.staged ?? files.filter((f) => f.area === "staged").length;

  // the commit button: why it is off, in the order the user can fix it
  const summary = draft.summary.trim();
  const commitWhy = !st ? t("git.act.checking") : st.busy ? t("git.act.err.busy") : st.blocked.commit && st.blocked.commit !== "nothing-staged" ? why(st.blocked.commit) : staged === 0 ? t("git.commit.hint.stage") : !summary ? t("git.commit.hint.summary") : null;
  const pushWhy = commitWhy ?? why(st?.blocked.commitPush);
  const doCommit = (push: boolean) => {
    if (push ? pushWhy : commitWhy) return;
    commit(draft.summary, draft.description, push, () => setDraft({ summary: "", description: "" }));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      doCommit(false);
    }
  };

  const behind = st?.behind ?? 0;
  const ahead = st?.ahead ?? 0;
  const over = draft.summary.length > SUMMARY_SOFT_MAX;
  const input = "w-full rounded-lg border border-line/70 bg-transparent px-2.5 text-theme-sm text-gray-800 outline-none placeholder:text-gray-400 focus:border-brand-400 dark:text-gray-200";

  return (
    <div className="grid gap-3 pb-1">
      {/* the branch and its upstream */}
      <div className="flex min-w-0 items-center gap-2 px-3 pt-3">
        <Icon name="git-branch" className="s16 shrink-0 text-brand-600 dark:text-brand-400" />
        <span dir="ltr" className="mono min-w-0 flex-1 truncate text-start text-theme-sm text-gray-900 dark:text-white" title={up ? `${branch} → ${up}` : (branch ?? "")}>
          <span className="font-semibold">{branch ?? (st?.detached ? "HEAD" : "…")}</span>
          {up ? <span className="text-muted"> → {up}</span> : st && branch ? <span className="text-muted"> · {t("git.sc.noUpstream")}</span> : null}
        </span>
        {(ahead > 0 || behind > 0) && (
          <span dir="ltr" className="mono shrink-0 text-[11px] text-muted" title={[ahead ? t("git.ahead", { n: ahead }) : "", behind ? t("git.behind", { n: behind }) : ""].filter(Boolean).join(" · ")}>
            {ahead > 0 && `↑${ahead}`}
            {ahead > 0 && behind > 0 && " "}
            {behind > 0 && `↓${behind}`}
          </span>
        )}
        <button
          type="button"
          onClick={() => pick("fetch")}
          disabled={!st || st.busy || !!st.blocked.fetch}
          title={st?.blocked.fetch ? `${t("git.act.fetch")}: ${why(st.blocked.fetch)}` : t("git.sc.fetchHint")}
          aria-label={t("git.act.fetch")}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-gray-500 hover:bg-strip disabled:opacity-45 dark:text-gray-400"
        >
          <Icon name="cloud-download" className="s16" />
        </button>
      </div>

      {/* what the upstream says */}
      {behind > 0 && up ? (
        <Banner tone="brand" icon="arrow-down-to-line" text={t("git.sc.behind", { upstream: up, n: behind })}>
          <button type="button" className="btn btn-solid h-7 shrink-0 px-2.5 text-theme-xs" disabled={!st || st.busy || !!st.blocked.pull} title={why(st?.blocked.pull) ?? undefined} onClick={() => pick("pull")}>
            {t("git.act.pull")}
          </button>
        </Banner>
      ) : remote?.ok && remote.moved && up ? (
        <Banner tone="brand" icon="cloud-download" text={t("git.sc.moved", { upstream: up })}>
          <button type="button" className="btn btn-tonal h-7 shrink-0 px-2.5 text-theme-xs" disabled={!st || st.busy || !!st.blocked.fetch} onClick={() => pick("fetch")}>
            {t("git.act.fetch")}
          </button>
        </Banner>
      ) : ahead > 0 && up ? (
        <Banner tone="muted" icon="arrow-up-from-line" text={t("git.sc.ahead", { upstream: up, n: ahead })} />
      ) : null}
      {remote && remote.checked && remote.ok === false && (
        <div role="alert" className="mx-3 flex items-start gap-2 rounded-lg border border-error-500/40 bg-error-500/10 px-2.5 py-2 text-theme-xs text-error-700 dark:text-error-300">
          <Icon name="alert" className="s14 mt-0.5 shrink-0" />
          <span dir="auto" className="min-w-0 flex-1 break-words" title={remote.detail || undefined}>
            <span className="font-semibold">{t("git.sc.unreachable", { upstream: remote.upstream ?? "" })}</span> {remote.message}
          </span>
          <button type="button" onClick={onRetryRemote} disabled={remoteBusy} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-error-500/40 px-2 py-0.5 font-medium hover:bg-error-500/10 disabled:opacity-60">
            <Icon name="refresh" className={`s12 ${remoteBusy ? "animate-spin" : ""}`} />
            {t("git.retry")}
          </button>
        </div>
      )}
      {repoWhy && (
        <p role="status" dir="auto" className="mx-3 flex items-start gap-2 rounded-lg bg-warning-500/10 px-2.5 py-1.5 text-theme-xs text-warning-800 dark:text-warning-300">
          <Icon name="alert" className="s14 mt-0.5 shrink-0" />
          {t("git.act.off", { why: repoWhy })}
        </p>
      )}

      {/* the action row */}
      <div role="toolbar" aria-label={t("git.act.toolbar")} title={t("git.act.safe")} className="grid grid-cols-5 gap-1.5 px-3">
        {(
          [
            { a: "pull", icon: "arrow-down-to-line", label: t("git.act.pull"), count: behind ? `↓${behind}` : "" },
            { a: "push", icon: "arrow-up-from-line", label: t("git.act.push"), count: ahead ? `↑${ahead}` : "" },
            { a: "branch", icon: "git-branch", label: t("git.sc.btn.branch"), count: "" },
            { a: "stash", icon: "archive", label: t("git.act.stash"), count: "" },
            { a: "pop", icon: "archive-restore", label: t("git.sc.btn.pop"), count: st?.stashes ? String(st.stashes) : "" },
          ] as { a: ToolbarAction; icon: string; label: string; count: string }[]
        ).map(({ a, icon, label, count }) => {
          const code = st ? st.blocked[a] : null;
          const off = !st || st.busy || !!code;
          return (
            <button
              key={a}
              type="button"
              disabled={off}
              onClick={() => pick(a)}
              title={code ? `${t(`git.act.${a}`)}: ${why(code)}` : t(`git.act.${a}`)}
              className="relative flex min-w-0 flex-col items-center gap-1 rounded-lg border border-line/70 px-1 pt-2 pb-1.5 text-[11px] leading-none font-medium text-gray-700 hover:bg-strip disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent dark:text-gray-300"
            >
              <Icon name={icon} className="s16" />
              <span className="max-w-full truncate">{label}</span>
              {count && (
                <span dir="ltr" className="mono absolute -top-2 end-1 rounded-full bg-brand-500 px-1.5 py-px text-[10px] leading-4 font-semibold text-white dark:bg-brand-400 dark:text-gray-950">
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* the commit box */}
      <div className="grid gap-2 px-3">
        <div className="relative">
          <input
            value={draft.summary}
            onChange={(e) => setDraft({ ...draft, summary: e.target.value.replace(/[\r\n]+/g, " ") })}
            onKeyDown={onKey}
            dir="auto"
            maxLength={500}
            placeholder={branch ? t("git.commit.summaryOn", { branch }) : t("git.commit.summary")}
            aria-label={t("git.commit.summary")}
            className={`h-9 pe-14 ${input}`}
          />
          <span dir="ltr" aria-live="polite" title={t("git.commit.counter", { max: SUMMARY_SOFT_MAX })} className={`mono pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 text-[11px] ${over ? "font-semibold text-warning-600 dark:text-warning-400" : "text-muted"}`}>
            {draft.summary.length}/{SUMMARY_SOFT_MAX}
          </span>
        </div>
        <textarea
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          onKeyDown={onKey}
          dir="auto"
          rows={3}
          maxLength={20000}
          placeholder={t("git.commit.description")}
          aria-label={t("git.commit.description")}
          className={`min-h-[64px] resize-y py-2 ${input}`}
        />
        <div className="flex">
          <button type="button" className="btn btn-solid h-9 flex-1 rounded-e-none" disabled={!!commitWhy} onClick={() => doCommit(false)} title={commitWhy ?? t("git.commit.shortcut")}>
            <Icon name="check" className="s14" />
            {t("git.commit.button")}
            {staged > 0 && <span className="mono text-[11px] opacity-80">({staged})</span>}
          </button>
          <button
            type="button"
            className="btn btn-solid h-9 rounded-s-none border-s-white/30 px-2 dark:border-s-gray-950/30"
            aria-haspopup="menu"
            aria-label={t("git.commit.more")}
            title={t("git.commit.more")}
            disabled={!st}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 240, y: r.bottom + 4 });
            }}
          >
            <Icon name="chevron-down" className="s14" />
          </button>
        </div>
        {commitWhy && st && (
          <p dir="auto" className="text-theme-xs text-muted">
            {commitWhy}
          </p>
        )}
        {over && !commitWhy && (
          <p dir="auto" className="text-theme-xs text-warning-700 dark:text-warning-300">
            {t("git.commit.long", { max: SUMMARY_SOFT_MAX })}
          </p>
        )}
      </div>
      {menu && (
        <RowMenu
          x={menu.x}
          y={menu.y}
          label={t("git.commit.more")}
          head={branch ? (up ? `${branch} → ${up}` : branch) : ""}
          items={[{ label: t("git.commit.andPush"), icon: "arrow-up-from-line", why: pushWhy, onSelect: () => doCommit(true) }]}
          onClose={() => setMenu(null)}
        />
      )}

      {/* the changed files */}
      <div className="border-t border-line/60">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">{t("git.sc.changes")}</span>
          <CountBadge>{total}</CountBadge>
          <div className="ms-auto flex gap-1">
            <SmallButton icon="plus" label={t("git.sc.stageAll")} disabled={!st || st.busy || quickBusy || !!st.blocked.stage} why={why(st?.blocked.stage)} onClick={() => quick({ action: "stage", all: true })} />
            <SmallButton icon="minus" label={t("git.sc.unstageAll")} disabled={!st || st.busy || quickBusy || !!st.blocked.unstage} why={why(st?.blocked.unstage)} onClick={() => quick({ action: "unstage", all: true })} />
          </div>
        </div>
        {!changes ? (
          <p className="px-3 pb-3 text-theme-xs text-muted">{t("git.loading")}</p>
        ) : total === 0 ? (
          <p className="px-3 pb-3 text-theme-xs text-muted">{t("git.wip.clean")}</p>
        ) : (
          AREAS.map((area) => {
            const list = files.filter((f) => f.area === area);
            if (!list.length) return null;
            return (
              <div key={area} className="pb-1">
                <div className="flex items-center gap-2 px-3 py-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
                  {t(`git.sc.area.${area}`)} <CountBadge>{list.length}</CountBadge>
                </div>
                <ul className="m-0 list-none p-0">
                  {list.map((f) => (
                    <FileLine
                      key={fileKey(f)}
                      f={f}
                      selected={selected === fileKey(f)}
                      onPick={() => onPickFile(f)}
                      busy={!st || st.busy || quickBusy || !!repoWhy}
                      onStage={area === "unstaged" || area === "untracked" ? () => quick({ action: "stage", paths: [f.path] }) : undefined}
                      onUnstage={area === "staged" ? () => quick({ action: "unstage", paths: [f.path] }) : undefined}
                    />
                  ))}
                </ul>
              </div>
            );
          })
        )}
        {changes?.filesTruncated && <p className="px-3 pb-2 text-theme-xs text-muted">{t("git.detail.filesCut")}</p>}
      </div>
    </div>
  );
}

function Banner({ tone, icon, text, children }: { tone: "brand" | "muted"; icon: string; text: string; children?: React.ReactNode }) {
  return (
    <div className={`mx-3 flex items-center gap-2 rounded-lg border px-2.5 py-2 text-theme-xs ${tone === "brand" ? "border-brand-500/35 bg-brand-500/10 text-brand-800 dark:text-brand-200" : "border-line/70 bg-strip/50 text-gray-700 dark:text-gray-300"}`}>
      <Icon name={icon} className="s14 shrink-0" />
      <span dir="auto" className="min-w-0 flex-1 break-words">
        {text}
      </span>
      {children}
    </div>
  );
}

function SmallButton({ icon, label, disabled, why, onClick }: { icon: string; label: string; disabled: boolean; why?: string | null; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={why ? `${label}: ${why}` : label} className="inline-flex items-center gap-1 rounded-md border border-line/70 px-2 py-1 text-theme-xs font-medium text-gray-700 hover:bg-strip disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent dark:text-gray-300">
      <Icon name={icon} className="s12" />
      {label}
    </button>
  );
}

/** One changed file: status letter, name then folder, +/-, and on hover (always on touch) Stage or Unstage. */
function FileLine({ f, selected, onPick, busy, onStage, onUnstage }: { f: WorkFile; selected: boolean; onPick: () => void; busy: boolean; onStage?: () => void; onUnstage?: () => void }) {
  const t = useT();
  const i = f.path.lastIndexOf("/");
  const name = f.path.slice(i + 1);
  const dir = i >= 0 ? f.path.slice(0, i) : "";
  const act = onStage ? { fn: onStage, icon: "plus", label: t("git.sc.stage") } : onUnstage ? { fn: onUnstage, icon: "minus", label: t("git.sc.unstage") } : null;
  return (
    <li className={`group flex items-center gap-1 pe-2 hover:bg-strip/70 ${selected ? "bg-brand-500/10" : ""}`}>
      <button type="button" onClick={onPick} aria-current={selected || undefined} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} className="flex min-w-0 flex-1 items-center gap-2 py-1 ps-3 text-start text-theme-xs">
        <StatusMark s={f.status} />
        <span dir="ltr" className="min-w-0 flex-1 truncate text-start">
          <span className={`mono ${selected ? "font-semibold" : ""} ${f.status === "D" ? "line-through" : ""} text-gray-900 dark:text-gray-100`}>{name}</span>
          {dir && <span className="mono ms-2 text-[11px] text-muted">{dir}</span>}
        </span>
        {!f.binary && (f.additions > 0 || f.deletions > 0) && (
          <span dir="ltr" className="mono shrink-0 text-[11px]">
            {f.additions > 0 && <span className="text-success-600 dark:text-success-400">+{f.additions}</span>}
            {f.additions > 0 && f.deletions > 0 && " "}
            {f.deletions > 0 && <span className="text-error-600 dark:text-error-400">-{f.deletions}</span>}
          </span>
        )}
      </button>
      {act && (
        <button
          type="button"
          onClick={act.fn}
          disabled={busy}
          aria-label={`${act.label}: ${f.path}`}
          title={act.label}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-gray-500 opacity-0 group-hover:opacity-100 hover:bg-strip hover:text-gray-900 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-30 [@media(hover:none)]:opacity-100 dark:text-gray-400 dark:hover:text-white"
        >
          <Icon name={act.icon} className="s14" />
        </button>
      )}
    </li>
  );
}

/** The stashes, read only: their own rows in a dashed box above the history. A click shows the stash as a commit. */
export function StashBox({ stashes, count, selected, onPick }: { stashes: Stash[]; count: number; selected: string | null; onPick: (sha: string) => void }) {
  const t = useT();
  if (!stashes.length) return null;
  const shown = stashes.slice(0, 5);
  return (
    <div className="mx-2 my-2 rounded-lg border border-dashed border-gray-400/60 py-1 dark:border-gray-500/60">
      <div className="flex items-center gap-2 px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-muted uppercase">
        <Icon name="archive" className="s12" />
        {t("git.sc.stashes")} <CountBadge>{count}</CountBadge>
      </div>
      <ul className="m-0 list-none p-0">
        {shown.map((s) => (
          <li key={s.sha}>
            <button type="button" onClick={() => onPick(s.sha)} aria-current={selected === s.sha || undefined} className={`flex w-full items-center gap-2 px-2.5 py-1 text-start text-theme-xs hover:bg-strip/70 ${selected === s.sha ? "bg-brand-500/10" : ""}`}>
              <span dir="ltr" className="mono shrink-0 text-[11px] text-muted">
                {s.ref}
              </span>
              <span dir="auto" className="min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200" title={s.subject}>
                {s.subject}
              </span>
              <span className="shrink-0 text-[11px] text-muted">
                <RelTime at={Date.parse(s.date)} />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {count > shown.length && <p className="px-2.5 pt-0.5 text-[11px] text-muted">{t("git.sc.moreStashes", { n: count - shown.length })}</p>}
    </div>
  );
}

/** The detail pane for a working-tree file: its path, its area, Stage / Unstage, and its diff (staged: index vs HEAD; changes: working tree vs index). */
export function WorkFilePane({ pid, f, ver, busy, quick, onClose }: { pid: string; f: WorkFile; ver: number; busy: boolean; quick: (p: ActionParams) => void; onClose: () => void }) {
  const t = useT();
  const canStage = f.area === "unstaged" || f.area === "untracked";
  const canUnstage = f.area === "staged";
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-line/60 px-3 py-2">
        <span className="text-theme-xs font-semibold text-gray-700 dark:text-gray-300">{t(`git.sc.area.${f.area}`)}</span>
        <div className="flex items-center gap-1">
          {canStage && <SmallButton icon="plus" label={t("git.sc.stage")} disabled={busy} onClick={() => quick({ action: "stage", paths: [f.path] })} />}
          {canUnstage && <SmallButton icon="minus" label={t("git.sc.unstage")} disabled={busy} onClick={() => quick({ action: "unstage", paths: [f.path] })} />}
          <button type="button" onClick={onClose} aria-label={t("git.detail.close")} className="rounded-md p-1.5 text-gray-500 hover:bg-strip lg:hidden">
            <Icon name="x" className="s16" />
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex items-center gap-2 px-3 py-2 text-theme-xs">
          <StatusMark s={f.status} />
          <span dir="ltr" className="mono min-w-0 flex-1 text-start break-all text-gray-900 dark:text-gray-100">
            {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
          </span>
          {f.status !== "D" && <OpenInCode path={f.path} className="rounded-md px-1.5 py-0.5 text-gray-600 hover:bg-strip hover:text-gray-900 dark:text-gray-400 dark:hover:text-white" />}
        </div>
        {f.area === "conflicted" && <p className="px-3 pb-2 text-theme-xs text-muted">{t("git.sc.conflictHint")}</p>}
        <DiffView key={ver} pid={pid} sha="WIP" file={f} area={f.area === "staged" || f.area === "unstaged" ? f.area : undefined} />
      </div>
    </>
  );
}
