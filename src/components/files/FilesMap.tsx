"use client";
// The files map: every tracked folder and file of the project as a flat star map (StarMap.tsx), the doc links between them in orange, a
// search box and a "Docs only" switch on top, a hover card with the path and the doc's title, and the reader (DocReader.tsx) on a click:
// a markdown file or a folder with a README / CLAUDE.md / AGENTS.md opens rendered, another file shows its last commits, a folder without
// a doc is zoomed into. Data: GET /api/p/:p/git/tree (server/git/tree.mjs + docs.mjs), read again when the tab comes back.
// The map comes in two views: the flat 2D star map (default) and a 3D one (StarMap3D.tsx, three.js, loaded only when chosen, wide screens with WebGL
// only); the choice is remembered per browser. The map surface is the app's card and follows the theme; the chrome on it follows the theme too, and the page direction (the canvas itself has no left/right).
// The 3D view has a Fly switch (keys move the camera). The settled places of each view are remembered per project in localStorage
// (src/lib/files/layout.mjs savePositions), so the next visit draws the map in place at once instead of laying it out again.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Icon } from "@/components/inbox/IconSprite";
import { useConfig, useT } from "@/context/ConfigContext";
import { useTheme } from "@/context/ThemeContext";
import { gitGet } from "@/lib/git/api";
import { buildMap, positions, resolveHref, ROOT, type MapApi, type MapData } from "@/lib/files/mapdata";
import { loadPositions, posKey, savePositions } from "@/lib/files/layout.mjs";
import { baseName, isDoc, mergeDocs, type DocsLayer, type Tree, type TreeNode } from "@/lib/git/tree";

// the canvas and d3-force load only on this page, in the browser; three.js only with the 3D view
const StarMap = dynamic(() => import("@/components/files/StarMap"), { ssr: false });
const StarMap3D = dynamic(() => import("@/components/files/StarMap3D"), { ssr: false });

const VIEW_KEY = "laneDeck.filesView";
/** localStorage, or null where the browser refuses it (private mode, blocked site data). */
function store(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
/** WebGL is there when a context can be made (a phone in power-saving mode or a blocked GPU says no). */
function hasWebGL() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

/** A failure while the 3D view starts (no context, out of memory) drops back to the flat map instead of breaking the page. */
class Guard3D extends React.Component<{ onFail: () => void; children: React.ReactNode }, { bad: boolean }> {
  state = { bad: false };
  static getDerivedStateFromError() {
    return { bad: true };
  }
  componentDidCatch() {
    this.props.onFail();
  }
  render() {
    return this.state.bad ? null : this.props.children;
  }
}

export default function FilesMap({ pid }: { pid: string }) {
  const t = useT();
  const { dark } = useTheme();
  const projectName = useConfig().project.name;
  const [tree, setTree] = useState<Tree | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [q, setQ] = useState("");
  const [docsOnly, setDocsOnly] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [reduced, setReduced] = useState(false);
  const [view, setView] = useState<"2d" | "3d">("2d");
  const [can3d, setCan3d] = useState(false);
  const [lost3d, setLost3d] = useState(false);
  const [fly, setFly] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const tipAt = useRef({ x: 0, y: 0 });
  const api = useRef<MapApi | null>(null);
  const last = useRef<{ "2d": MapData | null; "3d": MapData | null }>({ "2d": null, "3d": null });

  useEffect(() => setReduced(window.matchMedia("(prefers-reduced-motion: reduce)").matches), []);
  // the remembered view; 3D is offered from 768 px up and only with WebGL
  useEffect(() => {
    try {
      if (localStorage.getItem(VIEW_KEY) === "3d") setView("3d");
    } catch {
      /* no storage: 2D */
    }
    const mq = window.matchMedia("(min-width: 768px)");
    const gl = hasWebGL();
    const on = () => setCan3d(gl && mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const mode = view === "3d" && can3d && !lost3d ? "3d" : "2d";
  const choose = (v: "2d" | "3d") => {
    setView(v);
    setLost3d(false);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* not remembered */
    }
  };

  // the size of the drawing area
  useLayoutEffect(() => {
    const box = wrap.current;
    if (!box) return;
    const read = () => setSize({ w: Math.floor(box.clientWidth), h: Math.floor(box.clientHeight) });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // ---------- data ----------
  // The server answers at once from its warm copy (server/git/treestore.mjs): `stale` means a rebuild is under way (asked again shortly),
  // `docsPending` that the docs layer (titles, doc links) comes in a second, small request.
  useEffect(() => {
    let dead = false;
    let timer = 0;
    const load = (tries: number) => {
      gitGet<Tree>(pid, "tree")
        .then((d) => {
          if (dead) return;
          setErr(null);
          // the same build: keep the layout as it is (and the docs already merged into it)
          setTree((old) => (old && d.version && old.version === d.version && !(old.docsPending && !d.docsPending) ? old : d));
          if (d.docsPending)
            gitGet<DocsLayer>(pid, "tree?docs=1")
              .then((l) => !dead && setTree((old) => (old && old.version === l.version && old.docsPending ? mergeDocs(old, l) : old)))
              .catch(() => {
                /* the map works without its doc links */
              });
          if (d.stale && tries < 20) timer = window.setTimeout(() => load(tries + 1), 1500);
        })
        .catch((e) => !dead && setErr(String((e as Error).message || e)));
    };
    load(0);
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [pid, attempt]);

  // coming back to the tab: the project may have moved; a hidden tab stops drawing
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === "visible") {
        setAttempt((a) => a + 1);
        api.current?.resume();
      } else api.current?.pause();
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);

  // each view has its own layout: its places carry over a reload of the data, and over a visit (remembered per project and view)
  const built = useMemo(() => {
    if (!tree) return null;
    let prev = positions(last.current[mode]);
    if (!prev.size) prev = (() => {
      const s = store();
      return (s && loadPositions(s, posKey(pid, mode))) || new Map<string, number[]>();
    })();
    const g = buildMap(tree, projectName, docsOnly, prev, mode === "3d" ? 3 : 2);
    last.current[mode] = g;
    const dirs = g.stars.filter((n) => n.kind === "dir");
    const cached = dirs.length > 0 && dirs.filter((n) => prev.has(n.id)).length >= dirs.length * 0.9; // the places are (almost) all known
    return { g, cached };
  }, [tree, docsOnly, projectName, mode, pid]);
  const data = built?.g ?? null;
  const onSettled = useCallback(
    (pos: Map<string, number[]>) => {
      const s = store();
      if (s && pos.size) savePositions(s, posKey(pid, mode), pos);
    },
    [pid, mode],
  );

  const byId = useMemo(() => new Map((tree?.nodes ?? []).map((n) => [n.id, n])), [tree]);
  const matchSet = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s && data ? new Set(data.nodes.filter((n) => n.id.toLowerCase().includes(s)).map((n) => n.id)) : null;
  }, [q, data]);
  const first = matchSet && matchSet.size ? [...matchSet][0] : null;

  /** A click on the map: a doc (or a folder's doc) opens in the reader, another file shows its commits, a plain folder is zoomed into. */
  const pick = useCallback(
    (id: string) => {
      const n = byId.get(id);
      if (!n) return;
      if (n.kind === "file") setOpen(n.id);
      else if (n.doc) setOpen(n.doc);
      else api.current?.focus(id);
    },
    [byId],
  );
  const onReady = useCallback((a: MapApi | null) => {
    api.current = a;
  }, []);
  const close = useCallback(() => setOpen(null), []);
  /** A link inside the reader: a doc or a file opens in place, a folder opens its doc or is shown on the map. */
  const openPath = useCallback(
    (p: string) => {
      const n = byId.get(p);
      if (n?.kind === "dir") {
        if (n.doc) setOpen(n.doc);
        else {
          setOpen(null);
          api.current?.focus(p);
        }
      } else if (n || isDoc(p)) setOpen(p);
    },
    [byId],
  );
  /** A link in a doc -> the tracked path it means: relative to the doc; a wikilink (#wiki) also by path from the root, then by unique doc name. */
  const resolveLink = useCallback(
    (from: string, href: string) => {
      const wiki = href.endsWith("#wiki");
      const h = wiki ? href.slice(0, -5) : href;
      const rel = resolveHref(from, h);
      if (!wiki) return rel;
      const top = resolveHref("", h);
      for (const c of [rel, rel && `${rel}.md`, top, top && `${top}.md`]) if (c && byId.has(c)) return c;
      const key = (p: string) => baseName(p).replace(/\.(md|markdown)$/i, "").toLowerCase();
      const want = key(top ?? h);
      const hits = (tree?.nodes ?? []).filter((n) => n.kind === "file" && isDoc(n.id) && key(n.id) === want);
      return hits.length === 1 ? hits[0].id : null;
    },
    [byId, tree],
  );

  /** The hover card follows the pointer (not through React state: it moves on every mouse move) and stays inside the area. */
  const placeTip = useCallback(() => {
    const el = tip.current;
    const box = wrap.current;
    if (!el || !box) return;
    const { x, y } = tipAt.current;
    const W = box.clientWidth,
      H = box.clientHeight;
    const w = el.offsetWidth,
      h = el.offsetHeight;
    const left = x + 16 + w > W ? Math.max(6, x - w - 12) : x + 16;
    const top = Math.max(6, Math.min(H - h - 6, y + 14));
    el.style.transform = `translate(${left}px, ${top}px)`;
  }, []);
  useLayoutEffect(placeTip, [hover, placeTip]);
  const onPointer = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    tipAt.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    if (tip.current) placeTip();
  };

  const hov: TreeNode | undefined = hover ? byId.get(hover) : undefined;
  const hovName = hov ? (hov.id === ROOT ? projectName : hov.id) : "";
  // the doc's title, else its first line or the last commit subject; a title that only repeats the name says nothing
  const hovLine = hov ? [hov.title, hov.desc].find((x) => x && x.toLowerCase() !== baseName(hovName).toLowerCase()) || (hov.kind === "dir" ? t("fmap.files", { n: hov.files ?? 0 }) : "") : "";
  const empty = !!tree && tree.nodes.length <= 1;
  const ready = !!data && size.w > 0 && size.h > 0 && !empty;
  // the chrome on the map: dark glass on the dark card, white glass on the light card
  const ink = dark ? "border-white/10 bg-[#1a1c22]/90 text-white/90 hover:bg-[#23262c]" : "border-gray-300 bg-white/90 text-gray-800 hover:bg-gray-100";
  const pill = dark ? "bg-[#1a1c22]/90 text-white/80" : "bg-white/90 text-gray-700";
  const muted = dark ? "text-white/70" : "text-gray-600";
  const chip = `inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-theme-xs font-medium backdrop-blur ${ink}`;
  const sq = `grid h-8 w-8 place-items-center rounded-md border backdrop-blur ${ink}`;

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line/70" style={{ background: "var(--card)" }}>
      {/* the canvas and the hover card: no left/right in a map */}
      <div ref={wrap} dir="ltr" onPointerMove={onPointer} onPointerLeave={() => setHover(null)} className="absolute inset-0">
        {ready && (
          <div role="img" aria-label={t(mode === "3d" ? "fmap.canvas3d" : "fmap.canvas")} className="absolute inset-0 touch-none">
            {mode === "3d" ? (
              <Guard3D onFail={() => setLost3d(true)}>
                <StarMap3D data={data!} match={matchSet} hover={hover} reduced={reduced} cached={!!built?.cached} fly={fly} width={size.w} height={size.h} onHover={setHover} onPick={pick} onReady={onReady} onSettled={onSettled} />
              </Guard3D>
            ) : (
              <StarMap data={data!} match={matchSet} hover={hover} reduced={reduced} cached={!!built?.cached} width={size.w} height={size.h} onHover={setHover} onPick={pick} onReady={onReady} onSettled={onSettled} />
            )}
          </div>
        )}
        {/* text from the repository is rendered as text, never as HTML */}
        {hov && (
          <div ref={tip} className="pointer-events-none absolute left-0 top-0 z-10 w-max max-w-[min(360px,88%)] rounded-lg bg-white px-3 py-2 text-gray-900 shadow-[0_10px_30px_-8px_rgba(0,0,0,0.55)]">
            <p className="mono break-all text-[12px] font-bold leading-snug">
              {hovName}
              {hov.kind === "dir" && hov.id !== ROOT ? "/" : ""}
            </p>
            {hovLine && (
              <p dir="auto" className="mt-0.5 text-start text-[12.5px] leading-snug text-gray-700">
                {hovLine}
              </p>
            )}
          </div>
        )}
      </div>

      {/* the controls on the map */}
      <div className="pointer-events-none absolute inset-x-2 top-2 flex flex-wrap items-center gap-2">
        <div className="pointer-events-auto relative min-w-0 flex-[1_1_180px] sm:max-w-[320px]">
          <Icon name="search" className={`s14 pointer-events-none absolute z-10 start-2.5 top-1/2 -translate-y-1/2 ${dark ? "text-white/60" : "text-gray-500"}`} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && first) api.current?.focus(first);
              if (e.key === "Escape") setQ("");
            }}
            placeholder={t("fmap.search")}
            aria-label={t("fmap.search")}
            className={`h-8 w-full rounded-md border ps-8 pe-2 text-theme-xs outline-none backdrop-blur ${dark ? "border-white/10 bg-[#1a1c22]/90 text-white placeholder:text-white/50 focus:border-white/40" : "border-gray-300 bg-white/90 text-gray-900 placeholder:text-gray-500 focus:border-gray-500"}`}
          />
        </div>
        {matchSet && (
          <span role="status" className={`pointer-events-auto rounded-md px-2 py-1 text-theme-xs ${pill}`}>
            {t("fmap.matches", { n: matchSet.size })}
          </span>
        )}
        {tree?.stale && (
          <span role="status" className={`pointer-events-auto rounded-md px-2 py-1 text-theme-xs ${pill}`}>
            {t("fmap.updating")}
          </span>
        )}
        <div className="pointer-events-auto ms-auto flex items-center gap-1.5">
          {can3d && (
            <div role="group" aria-label={t("fmap.view")} title={t("fmap.view3dHint")} className={`inline-flex h-8 items-center rounded-md border p-0.5 backdrop-blur ${ink.replace(/hover:\S+/, "")}`}>
              {(["2d", "3d"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={mode === v}
                  onClick={() => choose(v)}
                  className={`h-6 rounded px-2 text-theme-xs font-semibold ${mode === v ? "bg-[#ff9230] text-white" : dark ? "text-white/80 hover:bg-white/10" : "text-gray-700 hover:bg-gray-200"}`}
                >
                  {t(v === "2d" ? "fmap.view2d" : "fmap.view3d")}
                </button>
              ))}
            </div>
          )}
          {mode === "3d" && (
            <button type="button" aria-pressed={fly} onClick={() => setFly((v) => !v)} title={t("fmap.flyHint")} className={`${chip} ${fly ? "border-[#ff9230]/70" : ""}`}>
              <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${fly ? "bg-[#ff9230]" : dark ? "bg-white/40" : "bg-gray-400"}`} />
              {t("fmap.fly")}
            </button>
          )}
          <button type="button" role="switch" aria-checked={docsOnly} onClick={() => setDocsOnly((v) => !v)} title={t("fmap.docsOnlyHint")} className={`${chip} ${docsOnly ? "border-[#ff9230]/70" : ""}`}>
            <span className={`relative inline-block h-3.5 w-6 rounded-full transition-colors ${docsOnly ? "bg-[#ff9230]" : dark ? "bg-white/25" : "bg-gray-300"}`}>
              <span className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-[inset-inline-start] ${docsOnly ? "start-3" : "start-0.5"}`} />
            </span>
            {t("fmap.docsOnly")}
          </button>
          <button type="button" onClick={() => api.current?.zoomBy(1.4)} aria-label={t("fmap.zoomIn")} title={t("fmap.zoomIn")} className={sq}>
            <Icon name="plus" className="s14" />
          </button>
          <button type="button" onClick={() => api.current?.zoomBy(1 / 1.4)} aria-label={t("fmap.zoomOut")} title={t("fmap.zoomOut")} className={sq}>
            <Icon name="minus" className="s14" />
          </button>
          <button type="button" onClick={() => api.current?.fit()} aria-label={t("fmap.fit")} title={t("fmap.fit")} className={sq}>
            <Icon name="maximize" className="s14" />
          </button>
        </div>
      </div>

      {lost3d && (
        <p role="status" className={`absolute inset-x-2 top-[5.5rem] w-fit max-w-[calc(100%-1rem)] rounded-md px-2.5 py-1 text-theme-xs ${pill}`}>
          {t("fmap.no3d")}
        </p>
      )}
      {tree?.truncated && (
        <p role="status" className={`absolute inset-x-2 top-12 w-fit max-w-[calc(100%-1rem)] rounded-md px-2.5 py-1 text-theme-xs ${pill}`}>
          {t("fmap.truncated")}
        </p>
      )}
      {!tree && !err && <p className={`absolute inset-0 grid place-content-center text-theme-sm ${muted}`}>{t("fmap.loading")}</p>}
      {empty && <p className={`absolute inset-0 grid place-content-center px-4 text-center text-theme-sm ${muted}`}>{t("fmap.empty")}</p>}
      {err && (
        <div className={`absolute inset-0 grid place-content-center justify-items-center gap-3 p-6 text-center text-theme-sm ${dark ? "text-white/80" : "text-gray-700"}`}>
          <p>{err}</p>
          <button type="button" onClick={() => setAttempt((a) => a + 1)} className={chip}>
            {t("fmap.retry")}
          </button>
        </div>
      )}

      {/* the key: what a dot and a line mean */}
      <ul className={`pointer-events-none absolute bottom-2 start-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 text-[11px] ${dark ? "bg-[#1a1c22]/90 text-white/80" : "bg-white/85 text-gray-700"}`}>
        <li className="flex items-center gap-1.5">
          <span className={`inline-block h-2 w-2 rounded-full ring-2 ${dark ? "bg-white ring-white/20" : "bg-gray-800 ring-gray-400/40"}`} />
          {t("fmap.legend.folder")}
        </li>
        <li className="flex items-center gap-1.5">
          <span className={`inline-block h-1 w-1 rounded-full ${dark ? "bg-[#cee8ff]" : "bg-slate-600"}`} />
          {t("fmap.legend.file")}
        </li>
        <li className="flex items-center gap-1.5">
          <span className="inline-block h-0.5 w-4 rounded bg-[#ff9230]" />
          {t("fmap.legend.link")}
        </li>
      </ul>

      {open && <DocReaderLazy path={open} resolve={resolveLink} onOpen={openPath} onClose={close} />}
    </div>
  );
}

const DocReaderLazy = dynamic(() => import("@/components/files/DocReader"), { ssr: false });
