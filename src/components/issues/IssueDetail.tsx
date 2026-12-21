"use client";
// The detail pane of the Issues page: one issue's description (markdown, rendered safely), its comments (paged), what happened
// to it (labels, assignments, state changes, pull requests that mention it) and a link to open it on GitHub. On a wide screen it
// sits beside the list; on a phone it is a sheet over the page (the parent decides, this fills either).
import React, { useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { RelTime } from "@/components/common/RelTime";
import { useT } from "@/context/ConfigContext";
import { md } from "@/lib/inbox/markdown";
import { issuesApi, type ApiError, type Comment, type IssueDetail, type Ref, type TimelineRow } from "@/lib/issues/api";
import { safeHtml } from "@/lib/issues/render.mjs";
import { Hourglass } from "@/components/ui/Hourglass";
import { ErrorNote, LabelChip, StateIcon } from "./IssuesParts";

const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);
const Login = ({ who }: { who: string | null }) => <span dir="ltr" className="font-medium text-gray-700 dark:text-gray-200">{who ?? "?"}</span>;

/** GitHub text -> HTML: the shared markdown renderer escapes everything, then non-http(s) links are turned into text. */
export function Markdown({ text }: { text: string }) {
  return <div className="md-doc min-w-0 text-theme-sm" dir="auto" dangerouslySetInnerHTML={{ __html: safeHtml(md(text)) }} />;
}

function RefLink({ r }: { r: Ref }) {
  const tone = r.state === "merged" ? "text-brand-600 dark:text-brand-400" : r.state === "open" ? "text-success-600 dark:text-success-400" : "text-muted";
  return (
    <a href={r.url} target="_blank" rel="noreferrer" title={r.title} className={`inline-flex min-w-0 items-baseline gap-1.5 hover:underline ${tone}`}>
      <span className="mono shrink-0" dir="ltr">#{r.number}</span>
      <span dir="auto" className="truncate text-gray-700 dark:text-gray-200">{r.title}</span>
    </a>
  );
}

function EventLine({ e }: { e: TimelineRow }) {
  const t = useT();
  const who = e.by ? <Login who={e.by} /> : t("issues.ev.someone");
  const bits = (key: string, vars: Record<string, React.ReactNode>) =>
    // The sentence is translated with placeholders, then the placeholders are swapped for elements, so word order follows the language.
    t(key, Object.fromEntries(Object.keys(vars).map((k) => [k, `\u0000${k}\u0000`])))
      .split("\u0000")
      .map((part, i) => (i % 2 ? <React.Fragment key={i}>{vars[part]}</React.Fragment> : part));
  let line: React.ReactNode;
  switch (e.type) {
    case "labeled": case "unlabeled": line = bits(`issues.ev.${e.type}`, { who, label: e.label ? <LabelChip l={e.label} /> : "" }); break;
    case "assigned": case "unassigned": line = bits(`issues.ev.${e.type}`, { who, to: <Login who={e.assignee ?? null} /> }); break;
    case "closed": line = bits(e.reason === "not_planned" ? "issues.ev.closedNotPlanned" : "issues.ev.closed", { who }); break;
    case "reopened": line = bits("issues.ev.reopened", { who }); break;
    case "milestoned": case "demilestoned": line = bits(`issues.ev.${e.type}`, { who, name: <strong dir="auto">{e.milestone}</strong> }); break;
    case "renamed": line = bits("issues.ev.renamed", { who, from: <s dir="auto">{e.rename?.from}</s>, to: <strong dir="auto">{e.rename?.to}</strong> }); break;
    case "cross-referenced": line = e.ref ? bits("issues.ev.mentioned", { who, ref: <RefLink r={e.ref} /> }) : null; break;
    default: line = null;
  }
  if (!line) return null;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-theme-xs text-muted">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-gray-300 dark:bg-gray-600" />
      <span className="min-w-0 break-words">{line}</span>
      <span aria-hidden="true">·</span>
      <RelTime at={at(e.at)} />
    </li>
  );
}

function CommentCard({ c }: { c: Comment }) {
  const t = useT();
  return (
    <li className="min-w-0 rounded-lg border border-line">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-strip/60 px-3 py-1.5 text-theme-xs text-muted">
        <Login who={c.author} />
        {c.bot && <span className="rounded border border-line px-1 leading-4">{t("issues.detail.bot")}</span>}
        <span aria-hidden="true">·</span>
        <RelTime at={at(c.at)} />
        {c.edited && <span>({t("issues.detail.edited")})</span>}
        {c.url && (
          <a href={c.url} target="_blank" rel="noreferrer" className="ms-auto text-muted hover:text-brand-600" aria-label={t("issues.detail.openGh")}>
            <Icon name="external" className="s14" />
          </a>
        )}
      </div>
      <div className="px-3 py-2">{c.body ? <Markdown text={c.body} /> : <p className="text-theme-sm text-muted">{t("issues.detail.noBody")}</p>}</div>
    </li>
  );
}

/** The pane. `n` is the issue number; `onClose` closes it. */
export default function IssueDetailPane({ pid, n, onClose, onError }: { pid: string; n: number; onClose: () => void; onError?: (e: ApiError) => void }) {
  const t = useT();
  const [d, setD] = useState<IssueDetail | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [more, setMore] = useState(false);

  const load = useCallback(
    (refresh: boolean, signal?: AbortSignal) =>
      issuesApi(pid).one(n, 1, refresh, signal).then((r) => {
        if (r.ok) { setD(r.data); setErr(null); } else if (r.error.code !== "aborted") { setErr(r.error); onError?.(r.error); }
      }),
    [pid, n, onError],
  );
  useEffect(() => {
    setD(null); setErr(null);
    const ac = new AbortController();
    load(false, ac.signal);
    return () => ac.abort();
  }, [load]);

  const loadMore = async () => {
    if (!d) return;
    setMore(true);
    const r = await issuesApi(pid).one(n, d.comments.page + 1, false);
    setMore(false);
    if (r.ok) setD({ ...d, comments: { ...r.data.comments, items: [...d.comments.items, ...r.data.comments.items] } });
    else setErr(r.error);
  };

  const i = d?.issue;
  return (
    <div className="flex min-h-0 flex-1 flex-col" role="region" aria-label={t("issues.detail.pane")}>
      <div className="flex items-start gap-2 border-b border-line px-3 py-2.5 sm:px-4">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="mono shrink-0 text-theme-xs text-muted" dir="ltr">#{n}</span>
            <h2 dir="auto" className="min-w-0 break-words text-theme-sm font-semibold text-gray-900 dark:text-white">{i?.title ?? ""}</h2>
          </div>
          {i && (
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-theme-xs text-muted">
              <StateIcon issue={i} className="s14" />
              <span>{t(i.state === "open" ? "issues.state.open" : "issues.state.closed")}</span>
              <span aria-hidden="true">·</span>
              <span>{t("issues.opened")} <RelTime at={at(i.created)} /> {t("issues.by")} <Login who={i.author} /></span>
              {i.locked && <span className="rounded border border-line px-1 leading-4">{t("issues.locked")}</span>}
            </p>
          )}
        </div>
        <a
          href={i?.url || undefined}
          target="_blank"
          rel="noreferrer"
          aria-disabled={!i}
          title={t("issues.detail.openTitle", { n })}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 text-theme-xs font-medium text-gray-700 hover:border-brand-500 hover:text-brand-600 dark:text-gray-200"
        >
          <span className="hidden sm:inline">{t("issues.detail.openGh")}</span>
          <Icon name="external" className="s14" />
        </a>
        <button type="button" onClick={onClose} aria-label={t("issues.detail.close")} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-gray-600 hover:border-brand-500 dark:text-gray-300">
          <Icon name="x" className="s14" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
        {err && !d && <ErrorNote error={err} />}
        {!d && !err && <Hourglass label={t("issues.detail.reading").replace(/…$/, "")} />}
        {d && i && (
          <div className="grid gap-4">
            {i.isPr && <p className="text-theme-xs text-muted">{t("issues.isPr")}</p>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-theme-xs">
              <dt className="text-muted">{t("issues.labels")}</dt>
              <dd className="flex min-w-0 flex-wrap gap-1.5">{i.labels.length ? i.labels.map((l) => <LabelChip key={l.name} l={l} />) : <span className="text-muted">{t("issues.noLabels")}</span>}</dd>
              <dt className="text-muted">{t("issues.assignees")}</dt>
              <dd className="flex min-w-0 flex-wrap gap-x-2">{i.assignees.length ? i.assignees.map((a) => <Login key={a} who={a} />) : <span className="text-muted">{t("issues.noAssignees")}</span>}</dd>
              {i.milestone && (<><dt className="text-muted">{t("issues.milestone")}</dt><dd dir="auto" className="min-w-0 break-words">{i.milestone}</dd></>)}
              {d.linked.length > 0 && (
                <>
                  <dt className="text-muted">{t("issues.linked")}</dt>
                  <dd className="grid min-w-0 gap-1">{d.linked.map((r) => <RefLink key={r.number} r={r} />)}</dd>
                </>
              )}
            </dl>

            <section aria-label={t("issues.detail.noBody")} className="rounded-lg border border-line px-3 py-2">
              {i.body ? <Markdown text={i.body} /> : <p className="text-theme-sm text-muted">{t("issues.detail.noBody")}</p>}
            </section>

            {d.timeline.some((e) => e.type !== "cross-referenced" || e.ref) && (
              <section aria-label={t("issues.detail.activity")}>
                <h3 className="mb-1.5 text-theme-xs font-semibold text-gray-700 dark:text-gray-200">{t("issues.detail.activity")}</h3>
                <ul className="grid gap-1.5">{d.timeline.map((e, k) => <EventLine key={k} e={e} />)}</ul>
              </section>
            )}

            <section aria-label={t("issues.detail.comments")}>
              <h3 className="mb-1.5 text-theme-xs font-semibold text-gray-700 dark:text-gray-200">
                {t("issues.detail.comments")} <span className="tnum text-muted">{i.comments}</span>
              </h3>
              {d.comments.error && <ErrorNote error={d.comments.error} />}
              {d.comments.items.length ? <ul className="grid gap-2">{d.comments.items.map((c) => <CommentCard key={c.id} c={c} />)}</ul> : !d.comments.error && <p className="text-theme-sm text-muted">{t("issues.detail.noComments")}</p>}
              {err && <div className="mt-2"><ErrorNote error={err} /></div>}
              {d.comments.hasMore && (
                <button type="button" className="btn btn-ghost mt-2" disabled={more} onClick={loadMore}>
                  {more && <Hourglass bare size={18} />} {t("issues.detail.moreComments")}
                </button>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
