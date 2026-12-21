"use client";
// /p/<project>/projects — the GitHub Projects (v2) boards of the project's repo: a project picker (the repo's linked projects, then the
// owner's others) with "New project", and for the chosen one a board grouped by Status (or any single-select field) or a table, with a
// keyword / assignee / label filter. Moving a card (drag, or the "Move to…" menu) is confirmed first, then done optimistically with a
// rollback on error. Data: server/projects/projects.mjs through src/lib/projects/api.ts. Nothing polls: GitHub is read when the page
// opens, on Refresh, after a write and when the tab comes back after a minute.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, PageHeader, Seg } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { useInbox } from "@/components/inbox/InboxContext";
import { RelTime } from "@/components/common/RelTime";
import AddItemModal, { type AddTarget } from "@/components/projects/AddItemModal";
import Board from "@/components/projects/Board";
import NewProjectModal from "@/components/projects/NewProjectModal";
import { ConfirmDialog, ProjectsError, errText } from "@/components/projects/ProjectsParts";
import Table from "@/components/projects/Table";
import { Hourglass } from "@/components/ui/Hourglass";
import { useProject, useT } from "@/context/ConfigContext";
import { createLatest } from "@/lib/issues/stale.mjs";
import { projectsApi, type ApiError, type Board as BoardData, type Item, type ProjectList } from "@/lib/projects/api";
import { columnsOf, defaultField, facets, filterItems, selectFields, withValue } from "@/lib/projects/board.mjs";

const selCls = "h-8 max-w-48 rounded-lg border border-line bg-transparent px-2 text-theme-xs text-gray-700 focus:border-brand-300 focus:outline-hidden dark:bg-gray-900 dark:text-gray-200";

export default function ProjectsPage() {
  const t = useT();
  const { id, projects } = useProject();
  const { toast } = useInbox();
  const repo = projects.find((p) => p.id === id)?.repo ?? null;
  const [ready, setReady] = useState(false);
  const [list, setList] = useState<ProjectList | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [fieldId, setFieldId] = useState<string | null>(null);
  const [view, setView] = useState<"board" | "table">("board");
  const [board, setBoard] = useState<BoardData | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [assignee, setAssignee] = useState("");
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState<AddTarget | "closed">("closed");
  const [pending, setPending] = useState<{ item: Item; optionId: string } | null>(null);
  const loadedAt = useRef(0);
  const latest = useRef(createLatest());

  // The chosen project, grouping field and view come from the URL once; after that the page keeps the URL in step (no history entries).
  const urlSel = useRef<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    urlSel.current = p.get("p");
    setFieldId(p.get("by")); setView(p.get("view") === "table" ? "table" : "board"); setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const u = new URL(window.location.href);
    const set = (k: string, v: string | null) => (v ? u.searchParams.set(k, v) : u.searchParams.delete(k));
    set("p", sel); set("by", fieldId); set("view", view === "table" ? "table" : null);
    window.history.replaceState(window.history.state, "", u);
  }, [ready, sel, fieldId, view]);

  const loadList = useCallback(async (refresh: boolean) => {
    setLoadingList(true);
    const r = await projectsApi(id).list(refresh);
    setLoadingList(false);
    if (!r.ok) { setErr(r.error); return null; }
    setErr(null); setList(r.data);
    setSel((cur) => {
      const all = r.data.projects;
      if (cur && all.some((p) => p.id === cur)) return cur;
      const want = urlSel.current;
      urlSel.current = null;
      return (want && all.find((p) => p.id === want)?.id) || (all.find((p) => p.linked && !p.closed) ?? all[0])?.id || null;
    });
    return r.data;
  }, [id]);
  useEffect(() => { if (ready) { loadList(false); } }, [ready, loadList]);

  const loadBoard = useCallback(async (refresh: boolean, quiet = false) => {
    if (!sel) { setBoard(null); return; }
    const ticket = latest.current.next();
    if (!quiet) setLoading(true);
    const r = await projectsApi(id).one(sel, refresh);
    if (!latest.current.isLatest(ticket)) return;
    setLoading(false);
    if (!r.ok) { if (r.error.code !== "aborted") { setErr(r.error); setBoard(null); } return; }
    setErr(null); setBoard(r.data); loadedAt.current = Date.now();
    setFieldId((cur) => (cur && r.data.fields.some((f) => f.id === cur) ? cur : defaultField(r.data.fields)));
  }, [id, sel]);
  useEffect(() => { if (ready && sel) { setBoard(null); loadBoard(false); } }, [ready, sel, loadBoard]);
  useEffect(() => {
    const vis = () => { if (!document.hidden && loadedAt.current && Date.now() - loadedAt.current > 60e3) loadBoard(false, true); };
    document.addEventListener("visibilitychange", vis);
    return () => document.removeEventListener("visibilitychange", vis);
  }, [loadBoard]);

  const field = useMemo(() => board?.fields.find((f) => f.id === fieldId && f.options) ?? null, [board, fieldId]);
  const choices = useMemo(() => (board ? selectFields(board.fields) : []), [board]);
  const fac = useMemo(() => facets(board?.items ?? []), [board]);
  const shown = useMemo(() => filterItems(board?.items ?? [], { q, assignee, label }), [board, q, assignee, label]);
  const cols = useMemo(() => columnsOf(field, shown), [field, shown]);
  const filtered = q.trim() !== "" || assignee !== "" || label !== "";
  const project = board?.project ?? list?.projects.find((p) => p.id === sel) ?? null;

  const refresh = async () => { await loadList(true); await loadBoard(true); };

  // A move: asked by a drag or the menu, confirmed in a dialog, then optimistic with a rollback.
  const confirmMove = async () => {
    if (!pending || !board || !field || !sel) return;
    const { item, optionId } = pending;
    setPending(null);
    const to = field.options?.find((o) => o.id === optionId)?.name ?? "";
    setBoard((b) => (b ? { ...b, items: withValue(b.items, item.id, field, optionId) } : b));
    const r = await projectsApi(id).move(sel, item.id, field.id, optionId);
    if (r.ok) {
      toast(t("gp.move.done"), t("gp.move.doneBody", { title: item.title, to }), "done");
      return;
    }
    setBoard((b) => (b ? { ...b, items: b.items.map((x) => (x.id === item.id ? item : x)) } : b));
    if (r.error.code === "scope" || r.error.code === "auth") setErr(r.error);
    toast(t("gp.move.failed"), `${errText(t, r.error)} ${t("gp.move.rolledBack")}`);
  };
  const askMove = (item: Item, optionId: string) => setPending({ item, optionId });

  const added = (title: string, partial: boolean) => {
    setAdding("closed");
    toast(t("gp.add.done"), partial ? t("gp.add.partial") : t("gp.add.doneBody", { title }), "done");
    loadBoard(true);
  };
  const created = async (p: { id: string } | null, e: ApiError | null) => {
    setCreating(false);
    if (e) setErr(e);
    const l = await loadList(true);
    if (p && l) { setSel(p.id); toast(t("gp.new.done"), t("gp.new.doneBody", { title: l.projects.find((x) => x.id === p.id)?.title ?? "" }), "done"); }
  };

  const moveTitle = pending ? pending.item.title : "";
  const moveTo = pending ? field?.options?.find((o) => o.id === pending.optionId)?.name ?? "" : "";
  const addTarget: AddTarget = adding === "closed" ? null : adding;
  const linkedRows = list?.projects.filter((p) => p.linked) ?? [];
  const otherRows = list?.projects.filter((p) => !p.linked) ?? [];
  const opt = (p: { id: string; title: string; closed: boolean; items: number }) => <option key={p.id} value={p.id}>{p.title}{p.closed ? ` (${t("gp.closed")})` : ""} · {t("gp.itemsN", { n: p.items })}</option>;

  return (
    <>
      <PageHeader title={t("gp.title")} desc={repo ? t("gp.desc", { repo }) : t("gp.descNoRepo")}>
        <span className="text-theme-xs text-muted">{board?.at ? <>{t("gp.updated")} <RelTime at={board.at} /></> : t("gp.reading")}</span>
        <button type="button" onClick={refresh} disabled={loading || loadingList} className="inline-flex items-center gap-2 rounded-lg border border-line bg-card px-3 py-1.5 text-theme-xs font-medium hover:border-brand-500 disabled:opacity-50">
          <Icon name="refresh" className={`s14 ${loading || loadingList ? "animate-spin motion-reduce:animate-none" : ""}`} /> {t("gp.refresh")}
        </button>
        <button type="button" className="btn btn-solid" onClick={() => setCreating(true)} disabled={!repo || !list}>
          <Icon name="plus" className="s14" />{t("gp.new")}
        </button>
      </PageHeader>

      {err && <ProjectsError error={err} />}

      <Card className="min-w-0 overflow-hidden">
        <div className="grid gap-2 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-0 max-w-full flex-1 basis-56 items-center gap-2 text-theme-xs text-gray-500 dark:text-gray-400">
              <span className="shrink-0">{t("gp.picker")}</span>
              <select value={sel ?? ""} onChange={(e) => { setSel(e.target.value || null); setQ(""); setAssignee(""); setLabel(""); }} disabled={!list?.projects.length} className={`${selCls} min-w-0 max-w-none flex-1`}>
                {!sel && <option value="">{t("gp.pick")}</option>}
                {linkedRows.length > 0 && <optgroup label={t("gp.linked")}>{linkedRows.map(opt)}</optgroup>}
                {otherRows.length > 0 && <optgroup label={t("gp.others", { owner: list?.owner.login ?? "" })}>{otherRows.map(opt)}</optgroup>}
              </select>
            </label>
            {project?.url && <a href={project.url} target="_blank" rel="noopener noreferrer" className="btn btn-ghost">{t("gp.openGh")}</a>}
          </div>
          {project?.description && <p dir="auto" className="text-theme-xs text-muted">{project.description}</p>}

          {board && (
            <div className="flex flex-wrap items-center gap-2">
              <Seg value={view} onChange={setView} label={t("gp.tabs")} className="w-full sm:w-auto" items={[{ v: "board" as const, label: t("gp.tab.board") }, { v: "table" as const, label: t("gp.tab.table") }]} />
              {view === "board" && choices.length > 0 && (
                <label className="flex items-center gap-1.5 text-theme-xs text-gray-500 dark:text-gray-400">
                  {t("gp.groupBy")}
                  <select value={field?.id ?? ""} onChange={(e) => setFieldId(e.target.value)} className={selCls}>{choices.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
                </label>
              )}
              <div className="relative min-w-0 flex-1 basis-44">
                <Icon name="search" className="s14 pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("gp.filter.ph")} aria-label={t("gp.filter.label")} dir="auto" maxLength={120} className="h-8 w-full rounded-lg border border-line bg-transparent ps-8 pe-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100" />
              </div>
              {fac.people.length > 0 && (
                <select aria-label={t("gp.filter.assignee")} value={assignee} onChange={(e) => setAssignee(e.target.value)} className={selCls}>
                  <option value="">{t("gp.filter.anyAssignee")}</option>
                  {fac.people.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              )}
              {fac.labels.length > 0 && (
                <select aria-label={t("gp.filter.label2")} value={label} onChange={(e) => setLabel(e.target.value)} className={selCls}>
                  <option value="">{t("gp.filter.labelAny")}</option>
                  {fac.labels.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
              )}
              {filtered && <button type="button" className="btn btn-ghost" onClick={() => { setQ(""); setAssignee(""); setLabel(""); }}>{t("gp.filter.clear")}</button>}
            </div>
          )}
        </div>

        <div role="region" aria-live="polite" aria-busy={loading || loadingList} className="relative min-w-0 border-t border-line px-3 py-3 sm:px-4">
          {(loading || loadingList) && !board && <Hourglass label={t("gp.loading")} />}
          {loading && board && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-start justify-center pt-10"><Hourglass label={t("gp.loading")} /></div>
          )}
          {!loadingList && list && !list.projects.length && !err && <p className="py-8 text-center text-theme-sm text-muted">{t("gp.empty")}</p>}
          {board && (
            <div inert={loading} className={loading ? "opacity-40" : ""}>
              {board.truncated && <p className="mb-2 text-theme-xs text-muted">{t("gp.truncated", { n: board.items.length, total: board.total })}</p>}
              {view === "table" ? (
                <Table items={shown} fields={board.fields} />
              ) : field ? (
                <Board cols={cols} field={field} onMove={askMove} onAdd={(optionId) => setAdding({ optionId, optionName: cols.find((c) => c.id === optionId)?.name ?? "" })} canAdd={!project?.closed} />
              ) : (
                <p className="py-6 text-center text-theme-sm text-muted">{t("gp.noSelectField")}</p>
              )}
            </div>
          )}
        </div>
      </Card>

      <ConfirmDialog open={!!pending} title={t("gp.move.title")} body={t("gp.move.body", { title: moveTitle, to: moveTo, project: project?.title ?? "" })} confirm={t("gp.move.confirm")} onConfirm={confirmMove} onClose={() => setPending(null)} />
      <NewProjectModal pid={id} repo={repo} owner={list?.owner ?? null} open={creating} onClose={() => setCreating(false)} onCreated={created} />
      {sel && <AddItemModal pid={id} repo={repo} projectId={sel} projectTitle={project?.title ?? ""} fieldId={field?.id ?? null} target={addTarget} open={adding !== "closed"} onClose={() => setAdding("closed")} onAdded={added} />}
    </>
  );
}
