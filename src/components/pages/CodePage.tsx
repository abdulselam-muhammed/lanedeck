"use client";
// /code — LD Code: the project folder (repoPath) in a VS Code-like workbench. The explorer is always on the left and the code always
// left to right, also in Arabic; the chrome around them follows the app's language. Read-only by default: Edit asks first (it
// changes the real files), every save shows the diff against the disk and asks again, and the server refuses a save when the file
// changed on disk since it was opened (Reload or Compare then). A tab with unsaved changes asks before it closes, and the page asks
// before it is left. ?path=<file>[&line=<n>] opens a file (the files map's and the Git page's "Open in LD Code").
// Keys: Ctrl+P quick open, Ctrl+F find (and replace) in the file, Ctrl+S save. On a phone the explorer is a sheet.
// Local-only, like its API (server/code/code.mjs): opened through a remote link, the page says so instead of showing the workbench.
// The editor (CodeMirror 6, its languages, the minimap, the diff) is a separate chunk loaded only by this page (next/dynamic).
import "@/components/code/code.css";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { useInbox } from "@/components/inbox/InboxContext";
import { useConfirm } from "@/components/ui/dialog/DialogProvider";
import Explorer, { gitMark } from "@/components/code/Explorer";
import QuickOpen from "@/components/code/QuickOpen";
import SaveDialog from "@/components/code/SaveDialog";
import type { Cursor, EditorApi } from "@/components/code/Editor";
import { useConfig, useProject, useT } from "@/context/ConfigContext";
import { useTheme } from "@/context/ThemeContext";
import { CodeError, errText, listFiles, normalize, readFile, type CodeFile, type FileList, type GitLetter, type Saved } from "@/lib/code/api";

const CodeEditor = dynamic(() => import("@/components/code/Editor"), { ssr: false });

type Tab = { path: string; name: string; sha: string; mtime: number; size: number; eol: "lf" | "crlf"; mixed: boolean; bom: boolean; git: GitLetter; disk: string; version: number; dirty: boolean };
const FILL_GAP = 42; // the status bar (24px) + the page padding
const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const tabOf = (f: CodeFile, version: number): Tab => ({ path: f.path, name: nameOf(f.path), sha: f.sha, mtime: f.mtime, size: f.size, eol: f.eol, mixed: f.mixed, bom: f.bom, git: f.git, disk: normalize(f.content), version, dirty: false });

export default function CodePage() {
  const t = useT();
  const { id: pid, base } = useProject();
  const { ui } = useConfig();
  const dir = ui.dir === "rtl" ? "rtl" : "ltr";
  const { dark } = useTheme();
  const { toast } = useInbox();
  const confirm = useConfirm();
  const router = useRouter();
  const qs = useSearchParams();

  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [canWrite, setCanWrite] = useState(true);
  const [opening, setOpening] = useState<string | null>(null);
  const [openErr, setOpenErr] = useState<{ path: string; text: string } | null>(null);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [lang, setLang] = useState<string | null>(null);
  const [quick, setQuick] = useState(false);
  const [files, setFiles] = useState<FileList | null>(null);
  const [saving, setSaving] = useState<{ tab: Tab; mine: string } | null>(null);
  const [ignored, setIgnored] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [sheet, setSheet] = useState(false);
  const [isGit, setIsGit] = useState(true);
  const [narrow, setNarrow] = useState(false);
  const [fillH, setFillH] = useState<number | null>(null);
  const [localOnly, setLocalOnly] = useState(false);
  const onLocalOnly = useCallback(() => setLocalOnly(true), []);
  const api = useRef<EditorApi | null>(null);
  const pendingLine = useRef<{ path: string; line: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const tRef = useRef(t); // useT() is new on every render: effects read it through this ref
  tRef.current = t;

  const tab = tabs.find((x) => x.path === active) ?? null;
  const dirtyCount = tabs.filter((x) => x.dirty).length;

  // the workbench fills the window below the page header; phones get the same, minus nothing else
  useEffect(() => {
    const fit = () => {
      const el = box.current;
      setNarrow(window.innerWidth < 1024);
      if (!el) return;
      setFillH(Math.max(380, Math.floor(window.innerHeight - el.getBoundingClientRect().top - window.scrollY - FILL_GAP)));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  const loadFiles = useCallback(() => {
    listFiles(pid).then(setFiles).catch(() => setFiles({ files: [], truncated: false }));
  }, [pid]);

  const openFile = useCallback(async (path: string, line?: number) => {
    setSheet(false);
    setOpenErr(null);
    if (line) pendingLine.current = { path, line };
    if (tabsRef.current.some((x) => x.path === path)) {
      setActive(path);
      if (line) api.current?.goto(path, line);
      return;
    }
    setOpening(path);
    try {
      const f = await readFile(pid, path);
      setCanWrite(f.canWrite);
      setTabs((ts) => (ts.some((x) => x.path === f.path) ? ts : [...ts, tabOf(f, 1)]));
      setActive(f.path);
      if (line) api.current?.goto(f.path, line);
    } catch (e) {
      if (e instanceof CodeError && e.code === "local-only") setLocalOnly(true);
      setOpenErr({ path, text: errText(t, e) });
    } finally {
      setOpening(null);
    }
  }, [pid, t]);

  // ?path=&line= opens a file (and the address follows the active tab)
  const qPath = qs.get("path");
  const qLine = Number(qs.get("line")) || undefined;
  useEffect(() => {
    if (qPath && qPath !== active) void openFile(qPath, qLine);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the address changes
  }, [qPath, qLine]);
  const hadActive = useRef(false);
  useEffect(() => {
    // an address is left alone until a tab was shown: a deep link that is still loading (or failed) keeps its ?path=
    if (!active && !hadActive.current) return;
    hadActive.current = true;
    const want = active ? `?path=${encodeURIComponent(active)}` : "";
    if (window.location.search !== want) window.history.replaceState(window.history.state, "", `${base}/code${want}`);
  }, [active, base]);

  const closeTab = useCallback(async (path: string) => {
    const x = tabsRef.current.find((y) => y.path === path);
    if (!x) return;
    if (x.dirty && !(await confirm({ title: t("code.closeDirty.title"), body: t("code.closeDirty.body", { name: x.name }), confirmLabel: t("code.closeDirty.confirm"), cancelLabel: t("code.cancel"), tone: "danger", icon: "alert" }))) return;
    setTabs((ts) => {
      const i = ts.findIndex((y) => y.path === path);
      const next = ts.filter((y) => y.path !== path);
      setActive((a) => (a === path ? (next[Math.min(i, next.length - 1)]?.path ?? null) : a));
      return next;
    });
  }, [confirm, t]);

  const toggleEdit = useCallback(async () => {
    if (editing) return setEditing(false);
    const ok = await confirm({ title: t("code.edit.title"), body: t("code.edit.body"), confirmLabel: t("code.edit.confirm"), cancelLabel: t("code.cancel"), tone: "danger", icon: "pencil" });
    if (ok) { setEditing(true); setTimeout(() => api.current?.focus(), 50); } // after the dialog gives the focus back
  }, [editing, confirm, t]);

  const requestSave = useCallback(() => {
    const x = tabsRef.current.find((y) => y.path === active);
    if (!x || !editing || !canWrite) return;
    const mine = api.current?.text(x.path);
    if (mine == null) return;
    setSaving({ tab: x, mine });
  }, [active, editing, canWrite]);

  const onSaved = useCallback((s: Saved, text: string) => {
    const path = saving?.tab.path;
    setSaving(null);
    if (!path) return;
    setTabs((ts) => ts.map((x) => (x.path === path ? { ...x, sha: s.sha, mtime: s.mtime, size: s.size, disk: text } : x)));
    api.current?.markSaved(path, text);
    toast(t("code.save.saved", { name: nameOf(path) }), "", "done");
    setReloadKey((k) => k + 1);
    // the file's git letter after the write (M now, most likely)
    readFile(pid, path).then((f) => setTabs((ts) => ts.map((x) => (x.path === path && x.sha === f.sha ? { ...x, git: f.git } : x)))).catch(() => {});
  }, [saving, toast, t, pid]);

  const reload = useCallback(async (path: string) => {
    const x = tabsRef.current.find((y) => y.path === path);
    if (!x) return;
    if (x.dirty && !(await confirm({ title: t("code.reload.title"), body: t("code.reload.body", { name: x.name }), confirmLabel: t("code.conflict.reload"), cancelLabel: t("code.cancel"), tone: "danger", icon: "refresh" }))) return;
    try {
      const f = await readFile(pid, path);
      setTabs((ts) => ts.map((y) => (y.path === path ? tabOf(f, y.version + 1) : y)));
      setSaving(null);
    } catch (e) {
      setSaving(null);
      setOpenErr({ path, text: errText(t, e) });
    }
  }, [confirm, pid, t]);

  // keys: Ctrl+S save, Ctrl+P quick open, Ctrl+F find (when the editor is not focused; inside it CodeMirror opens its own panel)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") { e.preventDefault(); requestSave(); }
      else if (k === "p" && !e.shiftKey) { e.preventDefault(); if (!files) loadFiles(); setQuick(true); }
      else if (k === "f" && !e.shiftKey && active && !(e.target as HTMLElement)?.closest?.(".cm-editor, input, textarea")) { e.preventDefault(); api.current?.find(); }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [requestSave, files, loadFiles, active]);

  // leaving with unsaved changes: the browser's own prompt on reload / close, ours on a link inside the app
  useEffect(() => {
    if (!dirtyCount) return;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      const tt = tRef.current;
      void confirm({ title: tt("code.leave.title"), body: tt("code.leave.body", { n: dirtyCount }), confirmLabel: tt("code.leave.confirm"), cancelLabel: tt("code.cancel"), tone: "danger", icon: "alert" }).then((ok) => ok && router.push(url.pathname + url.search + url.hash));
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("click", click, true);
    return () => { window.removeEventListener("beforeunload", unload); window.removeEventListener("click", click, true); };
  }, [dirtyCount, confirm, router]);

  const onReady = useCallback((a: EditorApi) => {
    api.current = a;
    const p = pendingLine.current;
    if (p) a.goto(p.path, p.line);
  }, []);
  const onDirty = useCallback((path: string, dirty: boolean) => setTabs((ts) => ts.map((x) => (x.path === path && x.dirty !== dirty ? { ...x, dirty } : x))), []);
  const onCursor = useCallback((c: Cursor) => setCursor(c), []);
  const onLang = useCallback((n: string | null) => setLang(n), []);
  const doc = useMemo(() => (tab ? { path: tab.path, text: tab.disk, version: tab.version } : null), [tab?.path, tab?.version]); // eslint-disable-line react-hooks/exhaustive-deps -- the text only matters with a new version
  const open = useMemo(() => tabs.map((x) => x.path), [tabs]);

  const explorer = (
    <Explorer pid={pid} active={active} ignored={ignored} onIgnored={setIgnored} reloadKey={reloadKey} onOpen={(p) => void openFile(p)} files={files} loadFiles={loadFiles} onGit={setIsGit} onLocalOnly={onLocalOnly} />
  );
  const mark = gitMark(tab?.git ?? null);
  const iconBtn = "inline-flex h-7 shrink-0 items-center gap-1.5 rounded px-2 text-[12px] text-[var(--ldc-fg)] hover:bg-[var(--ldc-hover)] disabled:cursor-not-allowed disabled:opacity-50";
  const crumbs = tab ? tab.path.split("/") : [];

  if (localOnly)
    return (
      <>
        <PageHeader title={t("code.title")} desc={t("code.desc")} />
        <div role="alert" className="mx-auto mt-6 grid max-w-lg justify-items-center gap-3 rounded-xl border border-line/70 bg-card p-6 text-center shadow-theme-xs">
          <span className="grid h-11 w-11 place-items-center rounded-full bg-warning-500/15 text-warning-600 dark:text-warning-400">
            <Icon name="lock" className="s18" />
          </span>
          <h2 className="text-base font-semibold text-gray-800 dark:text-white/90">{t("code.localOnly.title")}</h2>
          <p className="text-theme-sm leading-6 text-gray-500 dark:text-gray-400">{t("code.localOnly.body")}</p>
        </div>
      </>
    );

  return (
    <>
      <PageHeader title={t("code.title")} desc={t("code.desc")} />
      {/* one surface like VS Code: explorer on the left (also in RTL), the editor to its right, code left to right */}
      <div ref={box} dir="ltr" style={fillH ? { height: fillH } : undefined} className="ldc flex h-[70vh] min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--ldc-border)] bg-[var(--ldc-bg)] shadow-theme-xs">
        <div className="flex min-h-0 min-w-0 flex-1">
          {!narrow && <aside className="flex w-[260px] shrink-0 flex-col border-r border-[var(--ldc-border)]">{explorer}</aside>}
          <section className="flex min-w-0 flex-1 flex-col">
            {/* the tabs */}
            <div className="flex h-9 shrink-0 items-stretch bg-[var(--ldc-bar)]">
              {narrow && (
                <button type="button" onClick={() => setSheet(true)} aria-label={t("code.files")} title={t("code.files")} className="grid w-9 shrink-0 place-items-center border-r border-[var(--ldc-border)] hover:bg-[var(--ldc-hover)]">
                  <Icon name="folder" className="s16" />
                </button>
              )}
              <div role="tablist" aria-label={t("code.tabs")} className="ldc-tabs no-scrollbar flex min-w-0 flex-1 overflow-x-auto">
                {tabs.map((x) => {
                  const on = x.path === active;
                  const m = gitMark(x.git);
                  return (
                    <div key={x.path} className={`group flex shrink-0 items-center border-r border-[var(--ldc-border)] ${on ? "bg-[var(--ldc-bg)] shadow-[inset_0_1px_0_var(--ldc-focus)]" : "bg-[var(--ldc-tab)]"}`} onAuxClick={(e) => e.button === 1 && void closeTab(x.path)}>
                      <button type="button" role="tab" aria-selected={on} title={x.path} onClick={() => setActive(x.path)} className={`flex h-full items-center gap-1.5 ps-3 pe-1 text-[13px] ${on ? "" : "opacity-75"}`}>
                        <Icon name="file" className="s14 opacity-70" />
                        <span className={m ? m.cls : ""}>{x.name}</span>
                      </button>
                      <button type="button" onClick={() => void closeTab(x.path)} aria-label={t("code.closeTab", { name: x.name })} title={x.dirty ? t("code.dirty") : t("code.closeTab", { name: x.name })} className="me-1 grid h-5 w-5 place-items-center rounded hover:bg-[var(--ldc-hover)]">
                        {x.dirty ? (
                          <>
                            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[var(--ldc-fg)] group-hover:hidden" />
                            <Icon name="x" className="s12 hidden group-hover:block" />
                          </>
                        ) : (
                          <Icon name="x" className={`s12 ${on ? "" : "opacity-0 group-hover:opacity-100"}`} />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
            {/* path and the actions */}
            <div className="flex h-8 shrink-0 items-center gap-1 border-b border-[var(--ldc-border)] px-2">
              <nav aria-label={t("code.files")} className="mono flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-[12px] text-[var(--ldc-muted)]">
                {crumbs.map((c, i) => (
                  <React.Fragment key={i}>
                    {i > 0 && <Icon name="chevron-right" className="s12 shrink-0 opacity-60" />}
                    <span className={`truncate ${i === crumbs.length - 1 ? "text-[var(--ldc-fg)]" : ""}`}>{c}</span>
                  </React.Fragment>
                ))}
              </nav>
              <button type="button" onClick={() => { if (!files) loadFiles(); setQuick(true); }} title={`${t("code.quick.label")} (Ctrl+P)`} aria-label={t("code.quick.label")} className={iconBtn}>
                <Icon name="search" className="s14" />
              </button>
              <button
                type="button"
                onClick={() => void toggleEdit()}
                disabled={!canWrite && !editing}
                aria-pressed={editing}
                title={!canWrite ? t("code.edit.remote") : editing ? t("code.stopEdit") : t("code.edit")}
                className={`${iconBtn} ${editing ? "bg-warning-500/20 text-warning-700 dark:text-warning-300" : ""}`}
              >
                <Icon name={editing ? "lock-open" : "lock"} className="s14" />
                <span dir={dir}>{editing ? t("code.stopEdit") : t("code.edit")}</span>
              </button>
              {editing && (
                <button type="button" onClick={requestSave} disabled={!tab?.dirty} title={`${t("code.save")} (Ctrl+S)`} className={`${iconBtn} bg-[var(--ldc-focus)] text-white hover:brightness-110 hover:bg-[var(--ldc-focus)]`}>
                  <Icon name="save" className="s14" />
                  <span dir={dir}>{t("code.save")}</span>
                </button>
              )}
            </div>
            {/* the editor, or the welcome / an error */}
            <div className="relative min-h-0 flex-1">
              <CodeEditor doc={doc} open={open} readOnly={!editing} dark={dark} minimap={!narrow} onReady={onReady} onDirty={onDirty} onCursor={onCursor} onLang={onLang} />
              {openErr && (
                <div role="alert" className="absolute inset-x-0 top-0 z-10 flex items-start gap-2 border-b border-error-500/40 bg-error-500/10 px-3 py-2 text-[13px] backdrop-blur">
                  <Icon name="alert" className="s16 mt-0.5 shrink-0 text-error-600 dark:text-error-400" />
                  <div className="min-w-0 flex-1">
                    <p dir="auto" className="font-medium">{t("code.err.title", { name: nameOf(openErr.path) })}</p>
                    <p dir="auto" className="text-[var(--ldc-muted)]">{openErr.text}</p>
                  </div>
                  <button type="button" onClick={() => setOpenErr(null)} aria-label={t("code.close")} className="grid h-6 w-6 shrink-0 place-items-center rounded hover:bg-[var(--ldc-hover)]">
                    <Icon name="x" className="s14" />
                  </button>
                </div>
              )}
              {!tab && (
                <div className="grid h-full place-items-center p-6 text-center" dir={dir}>
                  <div className="grid max-w-sm gap-3">
                    <Icon name="code" className="mx-auto h-12 w-12 opacity-30" />
                    <h2 className="text-[15px] font-semibold">{opening ? t("code.loading") : t("code.welcome.title")}</h2>
                    <p className="text-[13px] text-[var(--ldc-muted)]">{t("code.welcome.body")}</p>
                    <dl className="mx-auto grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-[12px] text-[var(--ldc-muted)]">
                      {([["code.welcome.quick", "Ctrl+P"], ["code.welcome.find", "Ctrl+F"], ["code.welcome.save", "Ctrl+S"]] as const).map(([k, key]) => (
                        <React.Fragment key={k}>
                          <dt className="text-end">{t(k)}</dt>
                          <dd dir="ltr" className="mono text-start"><kbd className="rounded border border-[var(--ldc-border)] px-1.5">{key}</kbd></dd>
                        </React.Fragment>
                      ))}
                    </dl>
                    {narrow && (
                      <button type="button" onClick={() => setSheet(true)} className="mx-auto inline-flex items-center gap-1.5 rounded border border-[var(--ldc-border)] px-3 py-1.5 text-[13px] hover:bg-[var(--ldc-hover)]">
                        <Icon name="folder" className="s14" />
                        {t("code.files")}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
        {/* the status bar */}
        <div className="flex h-6 shrink-0 items-center gap-3 overflow-hidden bg-[var(--ldc-focus)] px-2 text-[12px] whitespace-nowrap text-white">
          <span className="inline-flex shrink-0 items-center gap-1" title={editing ? t("code.editing") : t("code.readOnly")}>
            <Icon name={editing ? "pencil" : "lock"} className="s12" />
            <span dir={dir}>{editing ? t("code.editing") : t("code.readOnly")}</span>
          </span>
          {!isGit && <span dir={dir} className="shrink-0 opacity-80">{t("code.status.noGit")}</span>}
          {tab && mark && <span className="shrink-0" title={t(mark.key)}>{mark.text} · <span dir={dir}>{t(mark.key)}</span></span>}
          {tab && <span className="mono hidden min-w-0 truncate opacity-90 sm:inline">{tab.path}</span>}
          <span className="flex-1" />
          {tab && cursor && (
            <>
              <span className="shrink-0" dir={dir}>
                {t("code.status.pos", { line: cursor.line, col: cursor.col })}
                {cursor.sel > 0 ? ` ${t("code.status.sel", { n: cursor.sel })}` : ""}
              </span>
              <span className="hidden shrink-0 sm:inline">{tab.bom ? t("code.status.bom") : "UTF-8"}</span>
              <span className="shrink-0" title={tab.mixed ? t("code.status.mixed") : undefined}>{tab.eol === "crlf" ? "CRLF" : "LF"}{tab.mixed ? "*" : ""}</span>
              <span className="hidden shrink-0 sm:inline" dir={lang ? "ltr" : dir}>{lang ?? t("code.status.plain")}</span>
            </>
          )}
        </div>
      </div>

      {narrow && sheet && (
        <div className="fixed inset-0 z-[100000] bg-black/40" onMouseDown={(e) => e.target === e.currentTarget && setSheet(false)}>
          <div dir="ltr" role="dialog" aria-modal="true" aria-label={t("code.explorer")} className="ldc absolute inset-y-0 left-0 flex w-[85vw] max-w-xs flex-col border-r border-[var(--ldc-border)] shadow-2xl">
            <div className="flex h-9 shrink-0 items-center justify-end bg-[var(--ldc-side)] px-1">
              <button type="button" onClick={() => setSheet(false)} aria-label={t("code.close")} className="grid h-7 w-7 place-items-center rounded hover:bg-[var(--ldc-hover)]">
                <Icon name="x" className="s16" />
              </button>
            </div>
            <div className="min-h-0 flex-1">{explorer}</div>
          </div>
        </div>
      )}
      {quick && <QuickOpen files={files} onClose={() => setQuick(false)} onPick={(p) => { setQuick(false); void openFile(p); }} />}
      {saving && (
        <SaveDialog
          pid={pid}
          tab={saving.tab}
          mine={saving.mine}
          dark={dark}
          onClose={() => setSaving(null)}
          onSaved={onSaved}
          onReload={() => void reload(saving.tab.path)}
        />
      )}
    </>
  );
}
