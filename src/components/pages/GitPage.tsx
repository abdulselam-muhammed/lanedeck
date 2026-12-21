"use client";
// /git — the project's source control. On a wide screen two panes: the source control panel at the start (branch and upstream, the
// action row, the commit box, the changed files, then the History: stashes and the commit graph, compact) and the detail pane (the
// picked file's diff or the picked commit). On a phone one column; the detail opens as a sheet. Every write is one of the safe git
// actions (src/components/git/GitActions.tsx, server/git/actions.mjs), confirmed with its exact commands (stage / unstage run at once:
// each one undoes the other); after one, everything on the page is read again. The changed files and the state are read again every
// few seconds while the tab is visible, so an edit made in an editor shows up by itself.
// The files map has its own sidebar entry (/files); the old ?view=map address goes there. ?sha=<commit> opens that commit (the files
// map's "Show in History").
// Data: /api/p/:p/git/{graph,branches,commit,diff,changes,actions,remote} (server/git/*.mjs); PR numbers + CI state from the merge board (/prs/board).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { PageHeader } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { BranchesPane } from "@/components/git/BranchesPane";
import { CommitPanel } from "@/components/git/CommitPanel";
import { GraphList, type Item, type PrInfo } from "@/components/git/GraphList";
import { useGitActions } from "@/components/git/GitActions";
import { SourceControl, StashBox, WorkFilePane, fileKey, type WorkFile } from "@/components/git/SourceControl";
import { useConfig, useProject, useT } from "@/context/ConfigContext";
import { gitGet } from "@/lib/git/api";
import { getRemote, type RemoteCheck } from "@/lib/git/actions";
import { matches, type Branches, type Changes, type GraphPage, type Commit, type Row, type Wip } from "@/lib/git/model";
import type { BoardSummary } from "@/lib/prs/useProjectPrs";


const PAGE = 200;
const POLL_MS = 5000;
const SPLIT_KEY = "lanedeck.git.panelWidth";
const FILL_GAP = 42; // status bar (24px) + page padding
const SPLIT_MIN = 280;
const SPLIT_DEFAULT = 400;

export default function GitPage() {
  const t = useT();
  const { id: pid, base } = useProject();
  const router = useRouter();
  const { ui } = useConfig();
  const dir = ui.dir === "rtl" ? "rtl" : "ltr";
  // the panel/detail split: the panel's width in px, remembered per browser; the split itself is always left to right
  const splitRef = useRef<HTMLDivElement>(null);
  const [gw, setGw] = useState(SPLIT_DEFAULT);
  const [drag, setDrag] = useState(false);
  // on a wide screen the split fills what is left of the window below the page header (the status bar and page padding stay clear): no page scroll
  const [fillH, setFillH] = useState<number | null>(null);
  useEffect(() => {
    const fit = () => {
      const el = splitRef.current;
      if (!el || window.innerWidth < 1024) return setFillH(null);
      setFillH(Math.max(460, Math.floor(window.innerHeight - el.getBoundingClientRect().top - FILL_GAP)));
    };
    fit();
    window.addEventListener("resize", fit);
    const ro = new ResizeObserver(fit);
    if (document.body) ro.observe(document.body);
    return () => {
      window.removeEventListener("resize", fit);
      ro.disconnect();
    };
  }, []);
  useEffect(() => {
    try {
      const n = Number(localStorage.getItem(SPLIT_KEY));
      if (Number.isFinite(n) && n >= SPLIT_MIN) setGw(n);
    } catch {}
  }, []);
  const clampGw = useCallback((n: number) => {
    const w = splitRef.current?.clientWidth ?? 0;
    const max = w ? Math.max(SPLIT_MIN, w * 0.6) : 1200;
    return Math.round(Math.min(max, Math.max(SPLIT_MIN, n)));
  }, []);
  const saveGw = useCallback(
    (n: number) => {
      const v = clampGw(n);
      setGw(v);
      try {
        localStorage.setItem(SPLIT_KEY, String(v));
      } catch {}
    },
    [clampGw],
  );
  const startDrag = (e: React.PointerEvent) => {
    const box = splitRef.current;
    if (!box) return;
    e.preventDefault();
    const left = box.getBoundingClientRect().left;
    let last = gw;
    setDrag(true);
    const move = (ev: PointerEvent) => {
      last = clampGw(ev.clientX - left);
      setGw(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setDrag(false);
      saveGw(last);
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const onSplitKey = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 80 : 20;
    if (e.key === "ArrowLeft") saveGw(gw - step);
    else if (e.key === "ArrowRight") saveGw(gw + step);
    else if (e.key === "Home") saveGw(SPLIT_MIN);
    else if (e.key === "Enter") saveGw(SPLIT_DEFAULT);
    else return;
    e.preventDefault();
  };
  const [commits, setCommits] = useState<Commit[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [maxLanes, setMaxLanes] = useState(1);
  const [head, setHead] = useState<GraphPage["head"]>({ branch: null, sha: null });
  const [wip, setWip] = useState<Wip | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [branches, setBranches] = useState<Branches | null>(null);
  const [prs, setPrs] = useState<Map<string, PrInfo>>(new Map());
  const [refName, setRefName] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [agentsOnly, setAgentsOnly] = useState(false);
  const [agentId, setAgentId] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [file, setFile] = useState<WorkFile | null>(null); // a working-tree file in the detail pane (else the commit `sel`)
  const [sheet, setSheet] = useState(false);
  const [showBranches, setShowBranches] = useState(false);
  const [jump, setJump] = useState<{ sha: string; n: number } | null>(null);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [remote, setRemote] = useState<RemoteCheck | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [ver, setVer] = useState(0); // bumped after a git action: the commit pane reads its commit (or the WIP) again
  const [filesVer, setFilesVer] = useState(0); // bumped when the changed files differ: the open diff is read again
  const gen = useRef(0); // a newer load makes the older answers obsolete
  const busy = useRef(false);
  const count = useRef(0);
  const lastChanges = useRef("");
  count.current = commits.length;

  const load = useCallback(
    async (reset: boolean) => {
      if (!reset && busy.current) return;
      busy.current = true;
      const g = reset ? ++gen.current : gen.current;
      setLoading(true);
      try {
        const skip = reset ? 0 : count.current;
        const qs = new URLSearchParams({ skip: String(skip), limit: String(PAGE), layout: "1" });
        if (refName) qs.set("ref", refName);
        const p = await gitGet<GraphPage>(pid, `graph?${qs}`);
        if (g !== gen.current) return;
        setErr(null);
        setHead(p.head);
        setWip(p.wip);
        setHasMore(p.hasMore);
        setMaxLanes((m) => Math.max(reset ? 1 : m, p.maxLanes ?? 1));
        setCommits((c) => (reset ? p.commits : [...c, ...p.commits]));
        setRows((r) => (reset ? (p.rows ?? []) : [...r, ...(p.rows ?? [])]));
      } catch (e) {
        if (g === gen.current) setErr(String((e as Error).message || e));
      } finally {
        if (g === gen.current) setLoading(false);
        busy.current = false;
      }
    },
    [pid, refName],
  );


  const loadSide = useCallback(() => {
    gitGet<Branches>(pid, "branches")
      .then(setBranches)
      .catch(() => {});
    // PR badges: the merge board already knows each PR's branch and CI; a project without GitHub simply has none
    fetch(`/api/p/${pid}/prs/board?summary=1`, { cache: "no-cache" })
      .then((r) => (r.ok ? (r.json() as Promise<BoardSummary>) : null))
      .then((b) => {
        const m = new Map<string, PrInfo>();
        for (const p of b?.prs ?? []) {
          if (!p.headRef || m.has(p.headRef)) continue;
          const ci = p.ci.fail > 0 ? "fail" : p.ci.run + p.ci.queue > 0 ? "run" : p.ci.pass > 0 ? "pass" : "none";
          m.set(p.headRef, { number: p.number, url: p.url, ci });
        }
        setPrs(m);
      })
      .catch(() => {});
  }, [pid]);

  /** The changed files and the stashes; the state only changes (and the open diff is read again) when they differ. */
  const loadChanges = useCallback(() => {
    gitGet<Changes>(pid, "changes")
      .then((c) => {
        const j = JSON.stringify(c);
        if (j === lastChanges.current) return;
        lastChanges.current = j;
        setChanges(c);
        setFilesVer((v) => v + 1);
      })
      .catch(() => {
        lastChanges.current = "";
        setChanges(null);
      });
  }, [pid]);

  const checkRemote = useCallback(
    (force: boolean) => {
      setRemoteBusy(true);
      getRemote(pid, force)
        .then(setRemote)
        .catch(() => setRemote(null))
        .finally(() => setRemoteBusy(false));
    },
    [pid],
  );

  useEffect(() => {
    setCommits([]);
    setRows([]);
    void load(true);
  }, [load]);
  useEffect(() => {
    loadSide();
    loadChanges();
    checkRemote(false);
  }, [loadSide, loadChanges, checkRemote]);
  const afterAction = useCallback(() => {
    void load(true);
    loadSide();
    loadChanges();
    checkRemote(true);
    setVer((v) => v + 1);
  }, [load, loadSide, loadChanges, checkRemote]);
  const ga = useGitActions(pid, { prs, onChanged: afterAction });
  const reloadActions = ga.reload;
  // coming back to the tab: the repo may have moved; while visible, the working tree is read again every few seconds
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === "visible") {
        void load(true);
        loadSide();
        loadChanges();
        reloadActions();
      }
    };
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      loadChanges();
      reloadActions();
    }, POLL_MS);
    document.addEventListener("visibilitychange", on);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", on);
    };
  }, [load, loadSide, loadChanges, reloadActions]);

  // the open file left its area (it was staged, unstaged or committed): follow it to where it is now, or close it
  useEffect(() => {
    if (!file || !changes) return;
    if (changes.files.some((f) => fileKey(f) === fileKey(file))) return;
    const moved = changes.files.find((f) => f.path === file.path);
    setFile(moved ?? null);
  }, [changes, file]);

  // agents: which local branches an agent worked on, and which agents
  const agentBranches = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const b of branches?.local ?? []) if (b.agents?.length) m.set(b.name, b.agents.map((a) => a.id));
    return m;
  }, [branches]);
  const agentList = useMemo(() => {
    const m = new Map<string, string>();
    for (const b of branches?.local ?? []) for (const a of b.agents ?? []) m.set(a.id, a.title);
    return [...m.entries()];
  }, [branches]);

  const isAgentCommit = useCallback(
    (c: Commit) => c.refs.some((r) => r.kind === "local" && agentBranches.has(r.name) && (!agentId || agentBranches.get(r.name)!.includes(agentId))),
    [agentBranches, agentId],
  );

  const filtering = !!q || agentsOnly;
  const items: Item[] = useMemo(() => {
    const out: Item[] = [];
    const showWip = wip && (!refName || refName === head.branch);
    if (showWip && !filtering) {
      const hi = head.sha ? commits.findIndex((c) => c.sha === head.sha) : -1;
      out.push({ kind: "wip", wip, lane: hi >= 0 ? (rows[hi]?.lane ?? 0) : 0 });
    }
    commits.forEach((c, i) => {
      const agent = isAgentCommit(c);
      if (q && !matches(c, q)) return;
      if (agentsOnly && !agent) return;
      out.push({ kind: "commit", c, row: rows[i] ?? null, agent });
    });
    return out;
  }, [commits, rows, wip, head, refName, q, agentsOnly, filtering, isAgentCommit]);

  const pick = useCallback((sha: string) => {
    setFile(null);
    setSel(sha);
    setSheet(true);
  }, []);
  const pickFile = useCallback((f: WorkFile) => {
    setFile(f);
    setSheet(true);
  }, []);
  const pickParent = useCallback((sha: string) => {
    setFile(null);
    setSel(sha);
    setJump((j) => ({ sha, n: (j?.n ?? 0) + 1 }));
  }, []);
  // ?view=map (the old Project graph) moved to the files map; ?sha=<commit> opens that commit (the files map's "Show in History")
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    if (qs.get("view") === "map") return router.replace(`${base}/files`);
    const sha = qs.get("sha");
    if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
      pickParent(sha);
      setSheet(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const needMore = useCallback(() => void load(false), [load]);
  const refresh = () => {
    setVer((v) => v + 1);
    void load(true);
    loadSide();
    loadChanges();
    checkRemote(true);
    ga.reload();
  };

  return (
    <>
      <PageHeader title={t("git.title")} desc={t("git.desc")}>
        <button type="button" onClick={refresh} className="inline-flex items-center gap-1.5 rounded-lg border border-line/70 px-3 py-1.5 text-theme-xs font-medium text-gray-700 hover:bg-strip dark:text-gray-300">
          <Icon name="refresh" className={`s14 ${loading ? "animate-spin" : ""}`} />
          {t("git.refresh")}
        </button>
      </PageHeader>

      {/* one continuous surface like VS Code: panel on the left, detail on the right (also in RTL), one 1px divider */}
      <div ref={splitRef} dir="ltr" style={{ "--gw": `${gw}px`, ...(fillH ? { height: fillH } : {}) } as React.CSSProperties} className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-line/70 bg-card shadow-theme-xs lg:flex-row">
        {/* the source control panel: one column, History at its end */}
        <div dir={dir} className="flex min-h-0 min-w-0 flex-col overflow-hidden lg:w-[var(--gw)] lg:max-w-[60%] lg:min-w-[280px] lg:shrink-0 lg:overflow-y-auto">
          <SourceControl
            pid={pid}
            st={ga.st}
            changes={changes}
            remote={remote}
            remoteBusy={remoteBusy}
            onRetryRemote={() => checkRemote(true)}
            repoWhy={ga.repoWhy}
            pick={ga.pick}
            quick={(p) => void ga.quick(p)}
            quickBusy={ga.quickBusy}
            commit={ga.commit}
            selected={file ? fileKey(file) : null}
            onPickFile={pickFile}
          />

          <section aria-label={t("git.sc.history")} className="flex h-[75dvh] min-h-[360px] shrink-0 flex-col border-t border-line/60 lg:h-auto lg:flex-1">
            <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
              <span className="me-auto text-[11px] font-semibold tracking-wide text-muted uppercase">{t("git.sc.history")}</span>
              <button
                type="button"
                onClick={() => setShowBranches(!showBranches)}
                aria-expanded={showBranches}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-theme-xs font-medium ${showBranches ? "border-brand-500/50 bg-brand-500/10 text-brand-700 dark:text-brand-300" : "border-line/70 text-gray-700 dark:text-gray-300"}`}
              >
                <Icon name="git-branch" className="s12" />
                {t("git.pane.branches")}
              </button>
              {agentList.length > 0 && (
                <button
                  type="button"
                  onClick={() => setAgentsOnly(!agentsOnly)}
                  aria-pressed={agentsOnly}
                  title={t("git.agentsOnlyHint")}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-theme-xs font-medium ${agentsOnly ? "border-violet-500/50 bg-violet-500/15 text-violet-700 dark:text-violet-300" : "border-line/70 text-gray-700 dark:text-gray-300"}`}
                >
                  <Icon name="bot" className="s12" />
                  {t("git.agentsOnly")}
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2">
              <div className="relative min-w-[140px] flex-1">
                <Icon name="search" className="s14 pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-gray-400" />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("git.search")} aria-label={t("git.search")} className="h-8 w-full rounded-md border border-line/70 bg-transparent ps-7 pe-2 text-theme-xs text-gray-800 outline-none focus:border-brand-400 dark:text-gray-200" />
              </div>
              {agentsOnly && agentList.length > 0 && (
                <select value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label={t("git.agent")} className="h-8 max-w-[160px] rounded-md border border-line/70 bg-card px-2 text-theme-xs text-gray-800 dark:text-gray-200">
                  <option value="">{t("git.anyAgent")}</option>
                  {agentList.map(([id, title]) => (
                    <option key={id} value={id}>
                      {title}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {showBranches && (
              <div className="flex max-h-64 min-h-0 flex-col overflow-hidden border-y border-line/60">
                <BranchesPane
                  branches={branches}
                  refName={refName}
                  onPick={(n) => {
                    setRefName(n);
                    setShowBranches(false);
                  }}
                  onMenu={(b, kind, x, y) => ga.openMenu({ sha: b.sha, refs: kind === "tag" ? [] : [{ name: b.name, kind, current: b.current }], x, y })}
                />
              </div>
            )}
            {refName && (
              <div className="flex items-center gap-2 border-y border-line/60 bg-brand-500/5 px-3 py-1.5 text-theme-xs text-gray-700 dark:text-gray-300">
                <span dir="ltr" className="mono truncate">
                  {t("git.showing", { ref: refName })}
                </span>
                <button type="button" onClick={() => setRefName(null)} className="ms-auto shrink-0 text-brand-600 hover:underline dark:text-brand-400">
                  {t("git.clearRef")}
                </button>
              </div>
            )}
            {!filtering && !refName && changes && <StashBox stashes={changes.stashes} count={changes.stashCount} selected={file ? null : sel} onPick={pick} />}
            {err ? (
              <div className="grid flex-1 place-content-center justify-items-center gap-3 p-6 text-center text-theme-sm text-muted">
                <p>{err}</p>
                <button type="button" onClick={refresh} className="rounded-lg border border-line/70 px-3 py-1.5 text-theme-xs font-medium text-gray-700 hover:bg-strip dark:text-gray-300">
                  {t("git.retry")}
                </button>
              </div>
            ) : items.length === 0 && !loading ? (
              <p className="px-4 py-10 text-center text-theme-sm text-muted">{filtering ? t("git.noMatches") : t("git.empty")}</p>
            ) : items.length === 0 ? (
              <p className="px-4 py-10 text-center text-theme-sm text-muted">{t("git.loading")}</p>
            ) : (
              <GraphList items={items} maxLanes={maxLanes} selected={file ? null : sel} prs={prs} plain={filtering} compact hasMore={hasMore} loading={loading} onSelect={pick} onNeedMore={needMore} scrollToSha={jump} onMenu={(c, x, y) => ga.openMenu({ sha: c.sha, refs: c.refs, x, y })} />
            )}
            {hasMore && !loading && !err && (
              <button type="button" onClick={needMore} className="border-t border-line/60 px-3 py-1.5 text-theme-xs font-medium text-brand-600 hover:bg-strip dark:text-brand-400">
                {t("git.loadMore")}
              </button>
            )}
          </section>
        </div>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("git.split.resize")}
          aria-valuenow={gw}
          aria-valuemin={SPLIT_MIN}
          tabIndex={0}
          onPointerDown={startDrag}
          onKeyDown={onSplitKey}
          onDoubleClick={() => saveGw(SPLIT_DEFAULT)}
          className="group relative z-10 hidden w-px shrink-0 cursor-col-resize touch-none bg-line/70 outline-none lg:block"
        >
          {/* a wider invisible hit area, lit while hovered, focused or dragged */}
          <span className={`absolute inset-y-0 -left-1 w-[9px] transition-colors group-hover:bg-brand-500/30 group-focus-visible:bg-brand-500/30 ${drag ? "bg-brand-500/30" : ""}`} />
        </div>

        {/* the detail: a pane on a wide screen, a full-screen sheet on a phone */}
        <div className={`${sheet ? "fixed inset-0 z-[100000] flex" : "hidden"} min-h-0 min-w-0 flex-col bg-white dark:bg-gray-900 lg:static lg:z-auto lg:flex lg:flex-1 lg:bg-transparent lg:dark:bg-transparent`} dir={dir}>
          {file ? (
            <WorkFilePane pid={pid} f={file} ver={filesVer} busy={!ga.st || ga.st.busy || ga.quickBusy || !!ga.repoWhy} quick={(p) => void ga.quick(p)} onClose={() => setSheet(false)} />
          ) : (
            <CommitPanel
              key={ver}
              pid={pid}
              sha={sel}
              onPick={pickParent}
              onClose={() => setSheet(false)}
              actions={
                sel && sel !== "WIP" && commits.some((c) => c.sha === sel) ? (
                  // the selected commit's action menu: on a phone the graph rows are narrow, so this is the easy way in
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-label={t("git.act.menu.for", { sha: sel.slice(0, 7) })}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setSheet(false); // the phone sheet sits above every layer; the menu and its dialog come next
                      ga.openMenu({ sha: sel, refs: commits.find((c) => c.sha === sel)?.refs ?? [], x: r.left, y: r.bottom + 2 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-theme-xs font-medium text-gray-600 hover:bg-strip dark:text-gray-300"
                  >
                    <Icon name="more-v" className="s16" />
                    {t("git.act.menu")}
                  </button>
                ) : null
              }
            />
          )}
        </div>
      </div>
      {ga.layer}
    </>
  );
}
