"use client";
// The right pane of the Git graph: one commit (or the working tree, sha "WIP"): subject, body, author, date, parents, the files it
// changed and, on click, one file's unified diff. Read only: a toolbar slot (`actions`) is left for the git actions of a later change.
import React, { useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { CountBadge } from "@/components/inbox/bits";
import { useT } from "@/context/ConfigContext";
import { gitGet } from "@/lib/git/api";
import { useAvatars } from "@/lib/git/avatars";
import { AuthorAvatar } from "@/components/git/AuthorAvatar";
import OpenInCode from "@/components/code/OpenInCode";
import type { CommitDetail, DiffAnswer, FileChange } from "@/lib/git/model";

const STATUS_TONE: Record<string, string> = {
  A: "text-success-600 dark:text-success-400",
  M: "text-warning-600 dark:text-warning-400",
  D: "text-error-600 dark:text-error-400",
  R: "text-brand-600 dark:text-brand-400",
  C: "text-brand-600 dark:text-brand-400",
  U: "text-error-600 dark:text-error-400",
  "?": "text-success-600 dark:text-success-400",
};

/** A file's status letter, coloured, with its meaning as the tooltip. */
export function StatusMark({ s }: { s: string }) {
  const t = useT();
  const k = s.charAt(0);
  return (
    <span title={t(`git.status.${k}`)} className={`mono inline-block w-4 shrink-0 text-center text-[12px] font-bold ${STATUS_TONE[k] ?? "text-gray-500"}`}>
      {k === "?" ? "N" : k}
    </span>
  );
}

/** The unified diff of one file: monospace, + and - lines coloured, notices for a cut or binary diff. Always left to right.
 *  `area` (working tree only): "staged" shows the index against HEAD, "unstaged" the working tree against the index. */
export function DiffView({ pid, sha, file, area }: { pid: string; sha: string; file: FileChange; area?: string }) {
  const t = useT();
  const [d, setD] = useState<DiffAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    const q = new URLSearchParams({ sha, path: file.path });
    if (file.oldPath) q.set("oldPath", file.oldPath);
    if (area) q.set("area", area);
    setD(null);
    setErr(null);
    gitGet<DiffAnswer>(pid, `diff?${q}`)
      .then((x) => !dead && setD(x))
      .catch((e) => !dead && setErr(String(e.message || e)));
    return () => {
      dead = true;
    };
  }, [pid, sha, file.path, file.oldPath, area]);
  const MAX = 4000;
  const lines = useMemo(() => (d && !d.binary ? d.diff.split("\n") : []), [d]);
  if (err) return <p className="px-3 py-2 text-theme-xs text-error-600 dark:text-error-400">{err}</p>;
  if (!d) return <p className="px-3 py-2 text-theme-xs text-muted">{t("git.diff.loading")}</p>;
  if (d.binary) return <p className="px-3 py-2 text-theme-xs text-muted">{t("git.diff.binary")}</p>;
  if (!d.diff.trim()) return <p className="px-3 py-2 text-theme-xs text-muted">{t("git.diff.empty")}</p>;
  return (
    <div dir="ltr" className="overflow-x-auto border-t border-line/60 bg-strip/40">
      {d.truncated && <p className="px-3 py-1.5 text-theme-xs text-warning-600 dark:text-warning-400">{t("git.diff.truncated")}</p>}
      <pre className="mono m-0 min-w-max py-1 text-[12px] leading-[18px]">
        {lines.slice(0, MAX).map((l, i) => {
          const c = l.charAt(0);
          let cls = "text-gray-700 dark:text-gray-300";
          if (l.startsWith("@@")) cls = "bg-brand-500/10 text-brand-700 dark:text-brand-300";
          else if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(l)) cls = "text-muted";
          else if (c === "+") cls = "bg-success-500/12 text-success-800 dark:text-success-300";
          else if (c === "-") cls = "bg-error-500/12 text-error-800 dark:text-error-300";
          return (
            <div key={i} className={`px-3 whitespace-pre ${cls}`}>
              {l || " "}
            </div>
          );
        })}
      </pre>
      {lines.length > MAX && <p className="px-3 py-1.5 text-theme-xs text-muted">{t("git.diff.cut", { n: lines.length - MAX })}</p>}
    </div>
  );
}

function FileRow({ pid, sha, f, open, onToggle }: { pid: string; sha: string; f: FileChange; open: boolean; onToggle: () => void }) {
  const t = useT();
  const i = f.path.lastIndexOf("/");
  return (
    <li className="border-b border-line/50 last:border-0">
      <div className="group flex items-center hover:bg-strip/70">
        <button type="button" onClick={onToggle} aria-expanded={open} title={t("git.diff.show")} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-start text-theme-xs">
          <Icon name="chevron-right" className={`s14 shrink-0 text-gray-400 transition ${open ? "rotate-90" : "rtl:rotate-180"}`} />
          <StatusMark s={f.status} />
          <span dir="ltr" className="mono min-w-0 flex-1 truncate text-start" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
            <span className="text-muted">{i >= 0 ? f.path.slice(0, i + 1) : ""}</span>
            <span className="text-gray-900 dark:text-gray-100">{f.path.slice(i + 1)}</span>
          </span>
          {!f.binary && (
            <span dir="ltr" className="mono shrink-0 text-[11px]">
              {f.additions > 0 && <span className="text-success-600 dark:text-success-400">+{f.additions}</span>}
              {f.additions > 0 && f.deletions > 0 && " "}
              {f.deletions > 0 && <span className="text-error-600 dark:text-error-400">-{f.deletions}</span>}
            </span>
          )}
        </button>
        {/* the working-tree version of the file (not this commit's): a deleted file has none */}
        {f.status !== "D" && <OpenInCode path={f.path} compact className="me-2 grid h-6 w-6 place-items-center rounded-md text-gray-500 opacity-0 group-hover:opacity-100 hover:bg-strip hover:text-gray-900 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 dark:text-gray-400 dark:hover:text-white" />}
      </div>
      {open && <DiffView pid={pid} sha={sha} file={f} />}
    </li>
  );
}

export function CommitPanel({ pid, sha, onPick, onClose, actions }: { pid: string; sha: string | null; onPick: (sha: string) => void; onClose: () => void; actions?: React.ReactNode }) {
  const t = useT();
  const [d, setD] = useState<CommitDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const avatarOf = useAvatars(pid, d && d.email ? [{ sha: d.sha, email: d.email }] : []);
  useEffect(() => {
    if (!sha) return;
    let dead = false;
    setD(null);
    setErr(null);
    setOpen(null);
    gitGet<CommitDetail>(pid, `commit/${sha}`)
      .then((x) => !dead && setD(x))
      .catch((e) => !dead && setErr(String(e.message || e)));
    return () => {
      dead = true;
    };
  }, [pid, sha]);

  const head = (
    <div className="flex items-center justify-between gap-2 border-b border-line/60 px-3 py-2">
      <span className="text-theme-xs font-semibold text-gray-700 dark:text-gray-300">{sha === "WIP" ? t("git.wip") : t("git.pane.detail")}</span>
      <div className="flex items-center gap-1">
        {actions}
        <button type="button" onClick={onClose} aria-label={t("git.detail.close")} className="rounded-md p-1.5 text-gray-500 hover:bg-strip lg:hidden">
          <Icon name="x" className="s16" />
        </button>
      </div>
    </div>
  );
  if (!sha)
    return (
      <>
        {head}
        <p className="px-4 py-10 text-center text-theme-sm text-muted">{t("git.detail.pick")}</p>
      </>
    );
  if (err)
    return (
      <>
        {head}
        <p className="px-4 py-6 text-theme-sm text-error-600 dark:text-error-400">{err}</p>
      </>
    );
  if (!d)
    return (
      <>
        {head}
        <p className="px-4 py-6 text-theme-sm text-muted">{t("git.diff.loading")}</p>
      </>
    );

  const wip = sha === "WIP";
  const groups: { area: string; files: FileChange[] }[] = wip
    ? (["conflicted", "staged", "unstaged", "untracked"] as const).map((a) => ({ area: a, files: d.files.filter((f) => f.area === a) })).filter((g) => g.files.length)
    : [{ area: "", files: d.files }];
  const add = d.files.reduce((n, f) => n + f.additions, 0);
  const del = d.files.reduce((n, f) => n + f.deletions, 0);
  const copy = () => {
    try {
      void navigator.clipboard.writeText(d.sha).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    } catch {
      /* clipboard not available (plain http, old browser): nothing to do */
    }
  };
  return (
    <>
      {head}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!wip && (
          <div className="border-b border-line/60 px-3 py-3">
            <h2 dir="auto" className="text-[15px] leading-snug font-semibold break-words text-gray-900 dark:text-white">
              {d.subject}
            </h2>
            {d.body ? (
              <p dir="auto" className="mt-2 text-theme-xs break-words whitespace-pre-wrap text-gray-600 dark:text-gray-400">
                {d.body}
              </p>
            ) : (
              <p className="mt-2 text-theme-xs text-muted">{t("git.detail.noBody")}</p>
            )}
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-theme-xs">
              <dt className="text-muted">{t("git.author")}</dt>
              <dd className="flex min-w-0 items-center gap-2 text-gray-800 dark:text-gray-200" title={d.email}>
                <AuthorAvatar name={d.author} av={avatarOf(d.email)} size={22} />
                <span className="min-w-0 truncate">{d.author}</span>
                {avatarOf(d.email)?.login && (
                  <span dir="ltr" className="mono shrink-0 text-[11px] text-muted">
                    @{avatarOf(d.email)?.login}
                  </span>
                )}
              </dd>
              <dt className="text-muted">{t("git.date")}</dt>
              <dd dir="ltr" className="mono text-start text-gray-800 dark:text-gray-200">
                {d.date.replace("T", " ")}
              </dd>
              <dt className="text-muted">SHA</dt>
              <dd className="flex items-center gap-1.5">
                <span dir="ltr" className="mono truncate text-gray-800 dark:text-gray-200">
                  {d.sha}
                </span>
                <button type="button" onClick={copy} title={t("git.detail.copy")} aria-label={t("git.detail.copy")} className="shrink-0 rounded p-1 text-gray-500 hover:bg-strip">
                  <Icon name={copied ? "check" : "copy"} className="s14" />
                </button>
                {copied && <span className="text-[11px] text-success-600 dark:text-success-400">{t("git.detail.copied")}</span>}
              </dd>
              {d.parents.length > 0 && (
                <>
                  <dt className="text-muted">{t("git.detail.parents")}</dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {d.parents.map((p) => (
                      <button key={p} type="button" onClick={() => onPick(p)} className="mono rounded border border-line/70 px-1.5 py-0.5 text-[11px] text-brand-600 hover:bg-strip dark:text-brand-400">
                        {p.slice(0, 8)}
                      </button>
                    ))}
                  </dd>
                </>
              )}
            </dl>
          </div>
        )}
        <div className="flex items-center gap-2 px-3 py-2 text-theme-xs text-muted">
          <span>{t("git.detail.files", { n: d.files.length })}</span>
          {(add > 0 || del > 0) && (
            <span dir="ltr" className="mono">
              <span className="text-success-600 dark:text-success-400">+{add}</span> <span className="text-error-600 dark:text-error-400">-{del}</span>
            </span>
          )}
        </div>
        {d.files.length === 0 && <p className="px-3 pb-4 text-theme-xs text-muted">{t("git.detail.noFiles")}</p>}
        {groups.map((g) => (
          <div key={g.area}>
            {g.area && (
              <div className="flex items-center gap-2 bg-strip/60 px-3 py-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
                {t(`git.area.${g.area}`)} <CountBadge>{g.files.length}</CountBadge>
              </div>
            )}
            <ul className="m-0 list-none p-0">
              {g.files.map((f) => {
                const key = `${g.area}:${f.path}`;
                return <FileRow key={key} pid={pid} sha={sha} f={f} open={open === key} onToggle={() => setOpen(open === key ? null : key)} />;
              })}
            </ul>
          </div>
        ))}
        {d.filesTruncated && <p className="px-3 py-2 text-theme-xs text-muted">{t("git.detail.filesCut")}</p>}
      </div>
    </>
  );
}
