"use client";
// LD Code's explorer: the project folder as a tree, one folder read at a time when it is opened (GET /code/tree), with git's
// markers (M, A, U for untracked, D for a deleted tracked file, a dot on folders with changes inside) and .gitignore'd entries
// hidden unless "show ignored" is on. A name filter searches every file of the project (the quick-open list) and shows the
// matches flat. Names are file names: always left to right.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import { CodeError, errText, listDir, type Entry, type FileList, type Listing } from "@/lib/code/api";
import { rankFiles } from "@/lib/code/match";

type Node = Listing | { error: string } | "loading";
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** The marker letter and its colour class; untracked shows as U like VS Code. */
export function gitMark(g: string | null): { text: string; cls: string; key: string } | null {
  if (!g) return null;
  if (g === "?") return { text: "U", cls: "g-u", key: "code.git.untracked" };
  return { text: g, cls: `g-${g}`, key: `code.git.${g}` };
}

export default function Explorer({
  pid, active, ignored, onIgnored, reloadKey, onOpen, files, loadFiles, onGit, onLocalOnly,
}: {
  pid: string; active: string | null; ignored: boolean; onIgnored: (v: boolean) => void; reloadKey: number;
  onOpen: (path: string) => void; files: FileList | null; loadFiles: () => void; onGit: (git: boolean) => void; onLocalOnly: () => void;
}) {
  const t = useT();
  const [nodes, setNodes] = useState<Map<string, Node>>(new Map());
  const [open, setOpen] = useState<Set<string>>(new Set([""]));
  const [q, setQ] = useState("");
  // useT() and the parent's callbacks are new on every render: read through refs so `load` changes only with the folder and the toggle
  const live = useRef({ t, onGit, onLocalOnly });
  live.current = { t, onGit, onLocalOnly };

  const load = useCallback(
    (dir: string) => {
      setNodes((m) => { const had = m.get(dir); return had && typeof had === "object" && "entries" in had ? m : new Map(m).set(dir, "loading"); });
      listDir(pid, dir, ignored)
        .then((l) => { setNodes((m) => new Map(m).set(dir, l)); if (dir === "") live.current.onGit(l.git); })
        .catch((e) => {
          if (e instanceof CodeError && e.code === "local-only") live.current.onLocalOnly();
          setNodes((m) => new Map(m).set(dir, { error: errText(live.current.t, e) }));
        });
    },
    [pid, ignored],
  );
  // every open folder is read again on refresh, on the ignored toggle and when the project changes
  useEffect(() => {
    setNodes(new Map());
    for (const d of open) load(d);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `open` is read, not watched: opening a folder loads it itself
  }, [load, reloadKey]);
  // the active file's folders open (a deep link, quick open)
  useEffect(() => {
    if (!active) return;
    const parts = active.split("/").slice(0, -1);
    const dirs = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    const missing = dirs.filter((d) => !open.has(d));
    if (!missing.length) return;
    setOpen((s) => new Set([...s, ...missing]));
    for (const d of missing) if (!nodes.has(d)) load(d);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the active file changes
  }, [active]);
  useEffect(() => {
    if (q && !files) loadFiles();
  }, [q, files, loadFiles]);

  const toggle = (dir: string) => {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(dir)) n.delete(dir);
      else {
        n.add(dir);
        const had = nodes.get(dir);
        if (!had || (typeof had === "object" && "error" in had)) load(dir);
      }
      return n;
    });
  };

  const hits = useMemo(() => (q.trim() && files ? rankFiles(files.files, q, 200) : []), [q, files]);
  const row = "flex w-full min-w-0 items-center gap-1 py-[3px] pe-2 text-start text-[13px] leading-[18px] hover:bg-[var(--ldc-hover)]";

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const n = nodes.get(dir);
    const pad = { paddingLeft: 8 + depth * 12 };
    if (!n || n === "loading") return <div style={pad} className="py-1 text-[12px] text-[var(--ldc-muted)]">{t("code.loading")}</div>;
    if ("error" in n) return <div style={pad} role="alert" className="py-1 pe-2 text-[12px] text-[var(--ldc-D)]">{n.error}</div>;
    if (!n.entries.length) return <div style={pad} className="py-1 text-[12px] text-[var(--ldc-muted)] italic">{t("code.empty")}</div>;
    return (
      <>
        {n.entries.map((e) => <React.Fragment key={e.name}>{renderRow(e, dir, depth)}</React.Fragment>)}
        {n.more > 0 && <div style={pad} className="py-1 text-[12px] text-[var(--ldc-muted)]">{t("code.more", { n: n.more })}</div>}
      </>
    );
  };

  const renderRow = (e: Entry, dir: string, depth: number) => {
    const p = join(dir, e.name);
    const isOpen = open.has(p);
    const mark = gitMark(e.git);
    const nameCls = `${e.ignored ? "g-ign" : mark ? mark.cls : ""} ${e.gone ? "line-through opacity-70" : ""}`;
    const title = [p, e.ignored ? t("code.ignored") : "", mark ? t(mark.key) : "", e.gone ? t("code.gone") : "", e.kind === "link" ? t("code.link") : "", e.changed ? t("code.changedBelow") : ""].filter(Boolean).join(" · ");
    const style = { paddingLeft: 8 + depth * 12 };
    if (e.kind === "dir") {
      return (
        <div role="treeitem" aria-expanded={isOpen} aria-selected={false}>
          <button type="button" onClick={() => toggle(p)} title={title} style={style} className={row}>
            <Icon name="chevron-right" className={`s14 shrink-0 opacity-70 transition-transform ${isOpen ? "rotate-90" : ""}`} />
            <Icon name={isOpen ? "folder-open" : "folder"} className="s14 shrink-0 text-[#dcb67a]" />
            <span className={`min-w-0 flex-1 truncate ${nameCls}`}>{e.name}</span>
            {e.changed && !e.ignored && <span aria-hidden="true" className="me-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ldc-M)]" />}
            {mark && <span className={`w-3 shrink-0 text-center text-[11px] font-semibold ${mark.cls}`}>{mark.text}</span>}
          </button>
          {isOpen && <div role="group">{renderDir(p, depth + 1)}</div>}
        </div>
      );
    }
    const disabled = e.kind === "link" || !!e.gone;
    const cur = active === p;
    return (
      <div role="treeitem" aria-selected={cur}>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onOpen(p)}
          title={title}
          style={style}
          aria-current={cur || undefined}
          className={`${row} ${cur ? "bg-[var(--ldc-active)]" : ""} disabled:cursor-default disabled:hover:bg-transparent`}
        >
          <span className="w-3.5 shrink-0" />
          <Icon name={e.kind === "link" ? "link" : "file"} className="s14 shrink-0 opacity-70" />
          <span className={`min-w-0 flex-1 truncate ${nameCls}`}>{e.name}</span>
          {mark && <span className={`w-3 shrink-0 text-center text-[11px] font-semibold ${mark.cls}`}>{mark.text}</span>}
        </button>
      </div>
    );
  };

  const iconBtn = "grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--ldc-muted)] hover:bg-[var(--ldc-hover)] hover:text-[var(--ldc-fg)]";
  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--ldc-side)]">
      <div className="flex h-9 shrink-0 items-center gap-1 px-3">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-wide uppercase">{t("code.explorer")}</span>
        <button type="button" onClick={() => onIgnored(!ignored)} aria-pressed={ignored} title={ignored ? t("code.hideIgnored") : t("code.showIgnored")} aria-label={ignored ? t("code.hideIgnored") : t("code.showIgnored")} className={`${iconBtn} ${ignored ? "text-[var(--ldc-fg)]" : ""}`}>
          <Icon name={ignored ? "eye" : "eye-off"} className="s14" />
        </button>
        <button type="button" onClick={() => setOpen(new Set([""]))} title={t("code.collapse")} aria-label={t("code.collapse")} className={iconBtn}>
          <Icon name="minus" className="s14" />
        </button>
      </div>
      <div className="shrink-0 px-2 pb-2">
        <input
          type="search"
          dir="auto"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && hits[0]) onOpen(hits[0]); if (e.key === "Escape") setQ(""); }}
          placeholder={t("code.filterPh")}
          aria-label={t("code.filterLabel")}
          spellCheck={false}
          className="h-7 w-full rounded border border-[var(--ldc-border)] bg-[var(--ldc-bg)] px-2 text-[12px] text-[var(--ldc-fg)] outline-none placeholder:text-[var(--ldc-muted)] focus:border-[var(--ldc-focus)]"
        />
      </div>
      <div className="ldc-rows min-h-0 flex-1 overflow-auto pb-2" role="tree" aria-label={t("code.explorer")}>
        {q.trim() ? (
          !files ? (
            <div className="px-3 py-1 text-[12px] text-[var(--ldc-muted)]">{t("code.loading")}</div>
          ) : hits.length === 0 ? (
            <div className="px-3 py-1 text-[12px] text-[var(--ldc-muted)]">{t("code.noMatch")}</div>
          ) : (
            <>
              {hits.map((p) => {
                const i = p.lastIndexOf("/");
                return (
                  <button key={p} type="button" onClick={() => onOpen(p)} title={p} className={`${row} ps-3 ${active === p ? "bg-[var(--ldc-active)]" : ""}`}>
                    <Icon name="file" className="s14 shrink-0 opacity-70" />
                    <span className="shrink-0">{p.slice(i + 1)}</span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--ldc-muted)]">{i > 0 ? p.slice(0, i) : ""}</span>
                  </button>
                );
              })}
              {files.truncated && <div className="px-3 py-1 text-[11px] text-[var(--ldc-muted)]">{t("code.listCut", { n: files.files.length })}</div>}
            </>
          )
        ) : (
          renderDir("", 0)
        )}
      </div>
    </div>
  );
}
