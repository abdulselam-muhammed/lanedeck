"use client";
// /p/<project>/issues — the issues of the project's GitHub repo: open / closed / all with counts, search, label, "assigned to me" and
// "opened by me" filters, a detail pane (beside the list on a wide screen, a sheet on a phone) and a New issue dialog.
// Data: server/issues/issues.mjs through src/lib/issues/api.ts. Nothing polls: GitHub is read when the page opens, when a filter
// changes, on Refresh, on "Load more" and when the tab comes back after a minute.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Card, PageHeader, Seg } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { useInbox } from "@/components/inbox/InboxContext";
import { RelTime } from "@/components/common/RelTime";
import IssueDetailPane from "@/components/issues/IssueDetail";
import NewIssueModal from "@/components/issues/NewIssueModal";
import { ErrorNote, LabelChip, StateIcon } from "@/components/issues/IssuesParts";
import { useProject, useT } from "@/context/ConfigContext";
import { Hourglass } from "@/components/ui/Hourglass";
import { createLatest } from "@/lib/issues/stale.mjs";
import { issuesApi, NO_FILTERS, type ApiError, type Filters, type Issue, type IssueList, type Label } from "@/lib/issues/api";

const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);
const chipBtn = (on: boolean) =>
  `inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-theme-xs font-medium whitespace-nowrap transition ${on ? "border-brand-500/60 bg-brand-500/15 text-brand-700 dark:text-brand-300" : "border-line text-gray-600 hover:border-brand-500 dark:text-gray-300"}`;

/** The filters of the page from its URL (?state=&q=&label=&assignee=me&author=me&n=). */
function fromUrl(): { f: Filters; n: number | null } {
  const p = new URLSearchParams(window.location.search);
  const s = p.get("state");
  const n = Number(p.get("n"));
  return {
    f: { state: s === "closed" || s === "all" ? s : "open", q: p.get("q") ?? "", labels: (p.get("label") ?? "").split(",").filter(Boolean).slice(0, 10), assignee: p.get("assignee") === "me", author: p.get("author") === "me" },
    n: Number.isInteger(n) && n > 0 ? n : null,
  };
}

function Row({ i, on, onPick, onLabel }: { i: Issue; on: boolean; onPick: () => void; onLabel: (name: string) => void }) {
  const t = useT();
  return (
    <li className={`relative border-t border-line first:border-t-0 ${on ? "bg-brand-500/[0.07]" : ""}`}>
      {on && <span aria-hidden="true" className="absolute inset-y-2 start-0 w-[3px] rounded-e-full bg-brand-500" />}
      <div className="flex min-w-0 items-start gap-2.5 px-3 py-2.5 sm:px-4">
        <span className="mt-0.5"><StateIcon issue={i} /></span>
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <button type="button" onClick={onPick} aria-current={on ? "true" : undefined} dir="auto" className="min-w-0 break-words text-start text-theme-sm font-semibold text-gray-900 hover:text-brand-600 dark:text-white dark:hover:text-brand-400">
              {i.title}
            </button>
            {i.labels.slice(0, 4).map((l) => <LabelChip key={l.name} l={l} onClick={() => onLabel(l.name)} />)}
            {i.labels.length > 4 && <span className="text-theme-xs text-muted" title={i.labels.slice(4).map((l) => l.name).join(", ")}>+{i.labels.length - 4}</span>}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-theme-xs text-muted">
            <span className="mono" dir="ltr">#{i.number}</span>
            <span>
              {t("issues.opened")} <RelTime at={at(i.created)} /> {t("issues.by")} <span dir="ltr" className="font-medium text-gray-600 dark:text-gray-300">{i.author ?? "?"}</span>
            </span>
            {i.comments > 0 && (
              <span className="inline-flex items-center gap-1" title={t("issues.commentsN", { n: i.comments })}>
                <Icon name="message" className="s14" />
                <span className="tnum">{i.comments}</span>
              </span>
            )}
            {i.milestone && <span dir="auto" className="max-w-40 truncate">{i.milestone}</span>}
            {i.assignees.length > 0 && <span dir="ltr" className="max-w-40 truncate">@{i.assignees.join(", @")}</span>}
          </div>
        </div>
      </div>
    </li>
  );
}

function Skeleton() {
  return (
    <ul aria-hidden="true">
      {Array.from({ length: 5 }, (_, k) => (
        <li key={k} className="grid gap-2 border-t border-line px-3 py-3 first:border-t-0 sm:px-4">
          <span className="h-3.5 w-2/3 animate-pulse rounded bg-strip motion-reduce:animate-none" />
          <span className="h-3 w-1/3 animate-pulse rounded bg-strip motion-reduce:animate-none" />
        </li>
      ))}
    </ul>
  );
}

export default function IssuesPage() {
  const t = useT();
  const { id, projects } = useProject();
  const { toast } = useInbox();
  const repo = projects.find((p) => p.id === id)?.repo ?? null;
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const [search, setSearch] = useState("");
  const [sel, setSel] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<IssueList | null>(null);
  const [rows, setRows] = useState<Issue[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [labels, setLabels] = useState<Label[]>([]);
  const [creating, setCreating] = useState(false);
  const loadedAt = useRef(0);
  // Tickets for list requests: a filter change retires every older request, "Load more" included.
  const latest = useRef(createLatest());

  // The filters and the open issue come from the URL once; after that the page keeps the URL in step (no history entries).
  useEffect(() => {
    const u = fromUrl();
    setF(u.f); setSearch(u.f.q); setSel(u.n); setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const u = new URL(window.location.href);
    const set = (k: string, v: string | null) => (v ? u.searchParams.set(k, v) : u.searchParams.delete(k));
    set("state", f.state === "open" ? null : f.state);
    set("q", f.q.trim() || null);
    set("label", f.labels.join(",") || null);
    set("assignee", f.assignee ? "me" : null);
    set("author", f.author ? "me" : null);
    set("n", sel ? String(sel) : null);
    window.history.replaceState(window.history.state, "", u);
  }, [ready, f, sel]);

  // Typing waits a moment before it becomes a search.
  useEffect(() => {
    if (search === f.q) return;
    const h = setTimeout(() => setF((x) => ({ ...x, q: search })), 300);
    return () => clearTimeout(h);
  }, [search, f.q]);

  const load = useCallback(
    async (refresh: boolean, signal?: AbortSignal) => {
      const ticket = latest.current.next();
      setLoading(true); setMore(false);
      const r = await issuesApi(id).list(f, 1, refresh, signal);
      if (!latest.current.isLatest(ticket)) return;
      if (!r.ok) {
        if (r.error.code === "aborted") return;
        setErr(r.error); setLoading(false);
        return;
      }
      setData(r.data); setRows(r.data.items); setErr(null); setLoading(false);
      loadedAt.current = Date.now();
    },
    [id, f],
  );
  useEffect(() => {
    if (!ready) return;
    const ac = new AbortController();
    load(false, ac.signal);
    return () => ac.abort();
  }, [ready, load]);
  useEffect(() => {
    if (!ready || !repo) return;
    const ac = new AbortController();
    issuesApi(id).labels(ac.signal).then((r) => { if (r.ok) setLabels(r.data.labels); });
    return () => ac.abort();
  }, [ready, id, repo]);
  // Back on the tab after a minute: look again (a 304 from GitHub is free).
  useEffect(() => {
    const vis = () => { if (!document.hidden && loadedAt.current && Date.now() - loadedAt.current > 60e3) load(false); };
    document.addEventListener("visibilitychange", vis);
    return () => document.removeEventListener("visibilitychange", vis);
  }, [load]);

  const loadMore = async () => {
    if (!data) return;
    const ticket = latest.current.next();
    setMore(true);
    const r = await issuesApi(id).list(f, data.page + 1, false);
    if (!latest.current.isLatest(ticket)) return;
    setMore(false);
    if (!r.ok) return setErr(r.error);
    setData(r.data);
    setRows((x) => [...x, ...r.data.items.filter((n) => !x.some((o) => o.number === n.number))]);
  };

  const addLabel = (name: string) => setF((x) => (x.labels.includes(name) || x.labels.length >= 10 ? x : { ...x, labels: [...x.labels, name] }));
  const filtered = f.labels.length > 0 || f.assignee || f.author || f.q.trim() !== "";
  const clear = () => { setSearch(""); setF({ ...NO_FILTERS, state: f.state }); };

  const created = (i: Issue) => {
    setCreating(false);
    toast(t("issues.new.done", { n: i.number }), t("issues.new.doneBody", { title: i.title }), "done");
    setSel(i.number);
    if (f.state === "closed") setF((x) => ({ ...x, state: "open" }));
    else load(true);
  };

  const items = [
    { v: "open" as const, label: t("issues.state.open"), n: data?.counts.open ?? undefined },
    { v: "closed" as const, label: t("issues.state.closed"), n: data?.counts.closed ?? undefined },
    { v: "all" as const, label: t("issues.state.all") },
  ];
  const unlabeled = labels.filter((l) => !f.labels.includes(l.name));

  return (
    <>
      <PageHeader title={t("issues.title")} desc={repo ? t("issues.desc", { repo }) : t("issues.descNoRepo")}>
        <span className="text-theme-xs text-muted">
          {data?.at ? <>{t("issues.updated")} <RelTime at={data.at} /></> : t("issues.reading")}
        </span>
        <button type="button" onClick={() => load(true)} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-line bg-card px-3 py-1.5 text-theme-xs font-medium hover:border-brand-500 disabled:opacity-50">
          <Icon name="refresh" className={`s14 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} /> {t("issues.refresh")}
        </button>
        <button type="button" className="btn btn-solid" onClick={() => setCreating(true)} disabled={!repo}>
          <Icon name="plus" className="s14" />{t("issues.new")}
        </button>
      </PageHeader>

      {err && <ErrorNote error={err} />}

      <div className={`grid min-w-0 gap-3 ${sel ? "lg:grid-cols-[minmax(0,1fr)_minmax(0,480px)]" : ""}`}>
        <Card className="min-w-0 overflow-hidden">
          <div className="grid gap-2 px-3 py-3 sm:px-4">
            <div className="flex flex-wrap items-center gap-2">
              <Seg value={f.state} onChange={(v) => setF({ ...f, state: v })} items={items} label={t("issues.state.label")} className="w-full sm:w-auto" />
              <div className="relative min-w-0 flex-1 basis-48">
                <Icon name="search" className="s14 pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("issues.search.ph")}
                  aria-label={t("issues.search.label")}
                  dir="auto"
                  maxLength={200}
                  className="h-8 w-full rounded-lg border border-line bg-transparent ps-8 pe-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("issues.filters")}>
              <button type="button" aria-pressed={f.assignee} className={chipBtn(f.assignee)} onClick={() => setF({ ...f, assignee: !f.assignee })}>{t("issues.filter.assigned")}</button>
              <button type="button" aria-pressed={f.author} className={chipBtn(f.author)} onClick={() => setF({ ...f, author: !f.author })}>{t("issues.filter.author")}</button>
              {unlabeled.length > 0 && f.labels.length < 10 && (
                <select
                  aria-label={t("issues.filter.label")}
                  value=""
                  onChange={(e) => e.target.value && addLabel(e.target.value)}
                  className="h-8 max-w-44 rounded-lg border border-line bg-transparent px-2 text-theme-xs text-gray-700 focus:border-brand-300 focus:outline-hidden dark:bg-gray-900 dark:text-gray-200"
                >
                  <option value="">{t("issues.filter.label")}…</option>
                  {unlabeled.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}
                </select>
              )}
              {f.labels.map((n) => {
                const l = labels.find((x) => x.name === n) ?? { name: n, color: "888888" };
                return (
                  <button key={n} type="button" onClick={() => setF({ ...f, labels: f.labels.filter((x) => x !== n) })} aria-label={t("issues.filter.labelRemove", { name: n })} className="inline-flex items-center gap-1 rounded-full border border-brand-500/50 bg-brand-500/10 ps-0.5 pe-1.5">
                    <LabelChip l={l} />
                    <Icon name="x" className="s14" />
                  </button>
                );
              })}
              {filtered && <button type="button" className="btn btn-ghost" onClick={clear}>{t("issues.filter.clear")}</button>}
            </div>
          </div>

          <div role="region" aria-live="polite" aria-busy={loading || more} className="relative">
            {loading && rows.length > 0 && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-start justify-center pt-10">
                <Hourglass label={t("issues.loading").replace(/…$/, "")} />
              </div>
            )}
            {loading && !rows.length && <span className="sr-only" role="status">{t("issues.loading")}</span>}
            {loading && !rows.length ? (
              <Skeleton />
            ) : rows.length ? (
              <>
                <ul inert={loading} className={`border-t border-line transition-opacity ${loading ? "pointer-events-none opacity-40" : ""}`}>
                  {rows.map((i) => <Row key={i.number} i={i} on={i.number === sel} onPick={() => setSel(i.number)} onLabel={addLabel} />)}
                </ul>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2.5 text-theme-xs text-muted sm:px-4">
                  <span className="tnum">{t("issues.total", { n: data?.total ?? rows.length })}</span>
                  {data?.hasMore && <button type="button" className="btn btn-ghost" disabled={more} onClick={loadMore}>{more ? <span className="inline-flex items-center gap-1.5"><Hourglass bare size={18} />{t("issues.loadingMore")}</span> : t("issues.more")}</button>}
                </div>
              </>
            ) : !err ? (
              <p className="border-t border-line px-3 py-8 text-center text-theme-sm text-muted sm:px-4">{t(filtered ? "issues.empty.filtered" : "issues.empty")}</p>
            ) : null}
          </div>
        </Card>

        {sel && (
          <>
            <button type="button" aria-label={t("issues.detail.close")} tabIndex={-1} onClick={() => setSel(null)} className="fixed inset-0 z-40 bg-gray-900/40 backdrop-blur-[2px] lg:hidden" />
            <aside className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88vh] min-h-[50vh] flex-col overflow-hidden rounded-t-2xl border border-line bg-card shadow-theme-lg lg:sticky lg:inset-auto lg:top-3 lg:z-auto lg:max-h-[calc(100vh-7rem)] lg:min-h-0 lg:self-start lg:rounded-xl lg:shadow-theme-xs">
              <IssueDetailPane key={sel} pid={id} n={sel} onClose={() => setSel(null)} />
            </aside>
          </>
        )}
      </div>

      <NewIssueModal pid={id} repo={repo} open={creating} labels={labels} onClose={() => setCreating(false)} onCreated={created} />
    </>
  );
}
