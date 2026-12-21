"use client";
// The files map's drawing (react-force-graph-2d: a canvas + d3-force): a flat star map on the card surface (transparent canvas). Files are
// tiny dots on short spokes around their folder, folders are slightly bigger dots with a faint ring, thin lines make the tree, and doc
// links are curved orange lines with a small arrow. Labels sit just after a dot: folders and the root, files when zoomed in, hovered or
// found, at most as many as the screen holds. Drag the background to pan, wheel or pinch to zoom, drag a folder or a doc to move it. The
// colours follow the app theme: pale on dark, dark slate on light (labels get a light halo there instead of the dark one).
// Speed: the library only simulates and draws the folders, docs and link ends (data.stars) and the doc links. The other files (data.dust)
// and every tree line are drawn here in a few batched paths per colour before the library's frame; the dust is hit-tested through a grid.
// Labels are pre-rendered with their halo once and stamped. The library stops drawing while nothing moves (autoPauseRedraw); the dust
// comes in on the first idle moment after the folders are on screen.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D from "react-force-graph-2d";
import { useTheme } from "@/context/ThemeContext";
import { configureForces, endId, fitFilter, folderBox, placeDust, positions, tickBudget, ROOT, type MapApi, type MapData, type MLink, type MNode } from "@/lib/files/mapdata";
import { buildGrid, gridNearest, labelBudget, labelPri, pickLabels, type Grid } from "@/lib/files/layout.mjs";

/** The map's colours for one theme: the same roles in both, so the drawing reads the same on a dark or a light card. */
type Pal = {
  file: string;
  dir: string;
  found: string;
  cross: string;
  crossLit: string;
  ring: string;
  hoverRing: string;
  labelFile: string;
  labelDir: string;
  halo: string;
  linkLit: string;
  linkDir: string;
  linkFile: string;
  linkDim: string;
  crossDim: string;
};
const DARK: Pal = {
  file: "rgba(206,232,255,0.9)",
  dir: "#ffffff",
  found: "#ffd166",
  cross: "rgba(255,146,48,0.78)",
  crossLit: "rgba(255,170,80,1)",
  ring: "rgba(255,255,255,0.22)",
  hoverRing: "rgba(255,255,255,0.95)",
  labelFile: "rgba(225,238,255,0.92)",
  labelDir: "rgba(255,255,255,0.96)",
  halo: "rgba(4,10,32,0.9)",
  linkLit: "rgba(235,244,255,0.8)",
  linkDir: "rgba(196,214,255,0.42)",
  linkFile: "rgba(176,204,255,0.24)",
  linkDim: "rgba(170,200,255,0.08)",
  crossDim: "rgba(255,146,48,0.16)",
};
const LIGHT: Pal = {
  file: "rgba(51,65,85,0.85)",
  dir: "#1f2937",
  found: "#b45309",
  cross: "rgba(234,88,12,0.85)",
  crossLit: "rgba(194,65,12,1)",
  ring: "rgba(31,41,55,0.25)",
  hoverRing: "rgba(17,24,39,0.9)",
  labelFile: "rgba(51,65,85,0.95)",
  labelDir: "rgba(17,24,39,0.96)",
  halo: "rgba(255,255,255,0.92)",
  linkLit: "rgba(71,85,105,0.85)",
  linkDir: "rgba(148,163,184,0.6)",
  linkFile: "rgba(148,163,184,0.4)",
  linkDim: "rgba(148,163,184,0.12)",
  crossDim: "rgba(234,88,12,0.18)",
};

type Props = {
  data: MapData;
  match: Set<string> | null;
  hover: string | null;
  reduced: boolean;
  /** the places came from the last visit: no warm-up, frame at once */
  cached: boolean;
  width: number;
  height: number;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
  onReady: (api: MapApi | null) => void;
  /** the layout came to rest (or a dot was moved): the places to remember */
  onSettled?: (pos: Map<string, number[]>) => void;
};
type Fg = {
  d3Force: (n: string, f?: unknown) => unknown;
  zoomToFit: (ms?: number, pad?: number, filter?: (n: object) => boolean) => unknown;
  zoom: (k?: number, ms?: number) => number;
  centerAt: (x?: number, y?: number, ms?: number) => unknown;
  pauseAnimation: () => unknown;
  resumeAnimation: () => unknown;
  screen2GraphCoords: (x: number, y: number) => { x: number; y: number };
};

/** The drawn radius in world units: the world size, but never under / over a few screen pixels (a dot stays a dot at any zoom). */
const drawn = (n: MNode, k: number) => {
  const lo = n.kind === "file" ? 1 : n.parent == null ? 3.2 : 2.3;
  const hi = n.kind === "file" ? 2.2 : n.parent == null ? 5.5 : 4.2;
  return Math.max(lo, Math.min(hi, n.r * k)) / k;
};

/** A label with its halo, drawn once into a small canvas (device pixels) and stamped every frame: no shadow blur per frame. */
type Stamp = { c: HTMLCanvasElement; w: number; h: number };
const stamps = new Map<string, Stamp>();
function stampOf(text: string, font: string, px: number, fill: string, halo: string, dpr: number): Stamp {
  const key = `${text}\u0000${font}\u0000${fill}\u0000${halo}\u0000${dpr}`;
  let s = stamps.get(key);
  if (s) return s;
  if (stamps.size > 4000) stamps.clear();
  const c = document.createElement("canvas");
  const x = c.getContext("2d")!;
  const f = `${font} ${px * dpr}px ui-sans-serif, system-ui, sans-serif`;
  x.font = f;
  const pad = Math.ceil(3 * dpr);
  const w = Math.ceil(x.measureText(text).width) + pad * 2;
  const h = Math.ceil(px * dpr * 1.5) + pad;
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  x.font = f;
  x.textBaseline = "middle";
  x.lineJoin = "round";
  x.lineWidth = 3 * dpr;
  x.strokeStyle = halo;
  x.strokeText(text, pad, h / 2);
  x.fillStyle = fill;
  x.fillText(text, pad, h / 2);
  s = { c, w, h };
  stamps.set(key, s);
  return s;
}

/** The first idle moment of the browser (a timeout where requestIdleCallback is missing). */
function whenIdle(f: () => void): () => void {
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(f, { timeout: 300 });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(f, 50);
  return () => window.clearTimeout(id);
}

export default function StarMap({ data, match, hover, reduced, cached, width, height, onHover, onPick, onReady, onSettled }: Props) {
  const { dark } = useTheme();
  const pal = useMemo(() => (dark ? DARK : LIGHT), [dark]);
  const fgRef = useRef<Fg | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement>(null);
  const autoFit = useRef(true);
  const touch = useRef(false);
  const zoomK = useRef(1);
  const moved = useRef(0); // bumps when the folders move (ticks, drags): the dust grid is rebuilt
  const grid = useRef<{ at: number; g: Grid<MNode> } | null>(null);
  const libHover = useRef<string | null>(null);
  const dustHover = useRef<string | null>(null);
  const said = useRef<string | null>(null);
  // the forces are set on an empty drawing first, then the data comes in: the first (warm-up) ticks already use them
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!fgRef.current) return;
    configureForces(fgRef.current);
    setArmed(true);
  }, []);
  // progressive: the folders and docs first, the dust on the first idle moment after (then it stays, also when the data is read again)
  const [showDust, setShowDust] = useState(false);
  useEffect(() => {
    if (!armed || showDust) return;
    return whenIdle(() => setShowDust(true));
  }, [armed, showDust]);
  const budget = useMemo(() => tickBudget(data, reduced, cached), [data, reduced, cached]);
  const graph = useMemo(() => ({ nodes: data.stars, links: data.links }), [data]);
  const EMPTY = useMemo(() => ({ nodes: [], links: [] }), []);

  const say = useCallback(() => {
    const id = libHover.current ?? dustHover.current;
    if (id === said.current) return;
    said.current = id;
    onHover(id);
  }, [onHover]);

  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !armed) return;
    const stop = () => (autoFit.current = false);
    const onDown = (e: PointerEvent) => {
      touch.current = e.pointerType === "touch";
      if ((e.target as HTMLElement)?.tagName === "CANVAS") stop(); // the user moves the view: no more automatic framing
    };
    const onWheel = (e: WheelEvent) => (e.target as HTMLElement)?.tagName === "CANVAS" && stop();
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onWheel, true);
    const ms = reduced ? 0 : 450;
    onReady({
      fit: () => fg.zoomToFit(ms, 40, fitFilter(data)),
      focus: (id) => {
        const box = folderBox(data, id);
        if (!box) return;
        stop();
        const file = data.byId.get(id)?.kind === "file";
        const k = file ? Math.max(fg.zoom(), 3) : Math.max(0.15, Math.min(8, (Math.min(width, height) / 2 - 30) / Math.max(10, box.radius)));
        fg.centerAt(box.x, box.y, ms);
        fg.zoom(k, ms);
      },
      zoomBy: (f) => {
        stop();
        fg.zoom(fg.zoom() * f, reduced ? 0 : 200);
      },
      pause: () => fg.pauseAnimation(),
      resume: () => fg.resumeAnimation(),
    });
    // remembered places are final: frame them at once; a fresh layout is framed early and again once it settles
    const early = window.setTimeout(() => autoFit.current && fg.zoomToFit(0, 40, fitFilter(data)), cached ? 0 : 600);
    return () => {
      window.clearTimeout(early);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onWheel, true);
      onReady(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, reduced, armed]);

  /** The dust dot under a point of the canvas (CSS pixels), through the grid. */
  const dustUnder = useCallback(
    (px: number, py: number) => {
      const fg = fgRef.current;
      if (!fg || !showDust || !data.dust.length) return null;
      if (!grid.current || grid.current.at !== moved.current) grid.current = { at: moved.current, g: buildGrid(data.dust, 8) };
      const k = zoomK.current;
      const w = fg.screen2GraphCoords(px, py);
      return gridNearest(grid.current.g, w.x, w.y, (touch.current ? 12 : 4) / k + 1.2);
    },
    [data, showDust],
  );
  useEffect(() => {
    grid.current = null;
    dustHover.current = null;
  }, [data]);
  const pending = useRef<{ x: number; y: number } | null>(null);
  const onMove = useCallback(
    (e: React.PointerEvent) => {
      const r = e.currentTarget.getBoundingClientRect();
      const first = !pending.current;
      pending.current = { x: e.clientX - r.left, y: e.clientY - r.top };
      if (!first) return;
      requestAnimationFrame(() => {
        const p = pending.current;
        pending.current = null;
        if (!p) return;
        const id = libHover.current ? null : dustUnder(p.x, p.y);
        if (id !== dustHover.current) {
          dustHover.current = id;
          if (boxRef.current) boxRef.current.style.cursor = id ? "pointer" : "";
          say();
        }
      });
    },
    [dustUnder, say],
  );

  const paint = useCallback(
    (nd: object, c: CanvasRenderingContext2D, k: number) => {
      const n = nd as MNode;
      if (n.x == null || n.y == null) return;
      const found = !!match && match.has(n.id);
      const dim = !!match && !found;
      const r = drawn(n, k) * (found ? 1.35 : 1);
      c.globalAlpha = dim ? 0.3 : 1;
      c.fillStyle = found ? pal.found : n.kind === "file" ? pal.file : pal.dir;
      c.beginPath();
      c.arc(n.x, n.y, r, 0, 6.2832);
      c.fill();
      if (n.kind === "dir") {
        // one faint ring, no glow
        c.strokeStyle = pal.ring;
        c.lineWidth = 1 / k;
        c.beginPath();
        c.arc(n.x, n.y, r + 2.2 / k, 0, 6.2832);
        c.stroke();
      }
      if (n.id === hover) {
        c.strokeStyle = pal.hoverRing;
        c.lineWidth = 1.4 / k;
        c.beginPath();
        c.arc(n.x, n.y, r + 3.5 / k, 0, 6.2832);
        c.stroke();
      }
      c.globalAlpha = 1;
    },
    // showDust: a redraw when the dust comes in (a new callback makes the library draw again)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [match, hover, pal, showDust],
  );
  const area = useCallback((nd: object, color: string, c: CanvasRenderingContext2D, k: number) => {
    const n = nd as MNode;
    if (n.x == null || n.y == null) return;
    c.fillStyle = color;
    c.beginPath();
    c.arc(n.x, n.y, drawn(n, k) + (touch.current ? 12 : 3) / k, 0, 6.2832);
    c.fill();
  }, []);

  /** The tree lines and the dust, before the library's frame: a few paths per colour, only what is on screen. */
  const under = useCallback(
    (c: CanvasRenderingContext2D, k: number) => {
      zoomK.current = k;
      placeDust(data);
      const m = c.getTransform();
      const pad = 20 / k;
      const x0 = -m.e / m.a - pad,
        x1 = (c.canvas.width - m.e) / m.a + pad,
        y0 = -m.f / m.d - pad,
        y1 = (c.canvas.height - m.f) / m.d + pad;
      const out = (a: MNode, b: MNode) => (a.x! < x0 && b.x! < x0) || (a.x! > x1 && b.x! > x1) || (a.y! < y0 && b.y! < y0) || (a.y! > y1 && b.y! > y1);
      // tree lines: lit (the hovered node's own), else by kind; all faint while searching
      const groups: [string, number, MNode[]][] = [
        [match ? pal.linkDim : pal.linkDir, 0.8, []],
        [match ? pal.linkDim : pal.linkFile, 0.5, []],
        [match ? pal.linkDim : pal.linkLit, 0.8, []],
      ];
      for (const n of data.nodes) {
        if (n.parent == null || (!n.star && !showDust) || n.x == null) continue;
        const p = data.byId.get(n.parent);
        if (!p || p.x == null || out(n, p)) continue;
        groups[hover && (n.id === hover || p.id === hover) ? 2 : n.kind === "dir" ? 0 : 1][2].push(n);
      }
      for (const [color, w, list] of groups) {
        if (!list.length) continue;
        c.strokeStyle = color;
        c.lineWidth = w / k;
        c.beginPath();
        for (const n of list) {
          const p = data.byId.get(n.parent!)!;
          c.moveTo(p.x!, p.y!);
          c.lineTo(n.x!, n.y!);
        }
        c.stroke();
      }
      if (!showDust) return;
      // the dust: one path per colour; a dot of a pixel or two is a square (cheaper than an arc)
      const dots: [string, number, MNode[]][] = [
        [pal.file, 1, []],
        [pal.file, 0.3, []],
        [pal.found, 1, []],
      ];
      for (const n of data.dust) {
        if (n.x == null || n.y == null || n.x < x0 || n.x > x1 || n.y < y0 || n.y > y1) continue;
        dots[match ? (match.has(n.id) ? 2 : 1) : 0][2].push(n);
      }
      for (const [color, alpha, list] of dots) {
        if (!list.length) continue;
        c.globalAlpha = alpha;
        c.fillStyle = color;
        c.beginPath();
        const big = color === pal.found ? 1.35 : 1;
        for (const n of list) {
          const r = drawn(n, k) * big;
          if (r * k < 1.6) c.rect(n.x! - r, n.y! - r, r * 2, r * 2);
          else {
            c.moveTo(n.x! + r, n.y!);
            c.arc(n.x!, n.y!, r, 0, 6.2832);
          }
        }
        c.fill();
      }
      c.globalAlpha = 1;
      const h = hover ? data.byId.get(hover) : undefined;
      if (h && !h.star && h.x != null && h.y != null) {
        c.strokeStyle = pal.hoverRing;
        c.lineWidth = 1.4 / k;
        c.beginPath();
        c.arc(h.x, h.y, drawn(h, k) + 3.5 / k, 0, 6.2832);
        c.stroke();
      }
    },
    [data, match, hover, pal, showDust],
  );

  /** A file's label fits once its folder is zoomed in far enough that neighbouring files are a text line apart on screen. */
  const roomy = useCallback(
    (n: MNode, k: number) => {
      const p = n.parent != null ? data.byId.get(n.parent) : undefined;
      if (!p || k < 2) return false;
      const gap = p.nFiles > 24 ? p.spoke * Math.sqrt(2.2 / p.nFiles) : (p.spoke * 6.28) / Math.max(1, p.nFiles);
      return gap * k >= 22;
    },
    [data],
  );

  /** Labels after everything else (on top of the lines and dots): only what is on screen, at most what the screen holds, stamped. */
  const labels = useCallback(
    (c: CanvasRenderingContext2D, k: number) => {
      const m = c.getTransform();
      const W = c.canvas.width,
        H = c.canvas.height;
      const dpr = W / Math.max(1, width);
      const fewFound = match ? match.size < 80 : false;
      const cands: { n: MNode; sx: number; sy: number; pri: number }[] = [];
      for (const n of data.nodes) {
        if (n.x == null || n.y == null || (!n.star && !showDust)) continue;
        if (n.kind === "file" && k < 2 && n.id !== hover && !(match && fewFound && match.has(n.id))) continue; // the common case, cheaply
        const found = !!match && match.has(n.id);
        const pri = labelPri({ kind: n.kind, isRoot: n.id === ROOT, top: n.parent == null || n.parent === ROOT, files: n.files ?? 0, ext: n.ext, k, hover: n.id === hover, found, searching: !!match, fewFound, roomy: n.kind === "file" && roomy(n, k) });
        if (pri < 0) continue;
        const sx = m.a * n.x + m.e,
          sy = m.d * n.y + m.f;
        if (sx < -400 * dpr || sx > W + 10 || sy < -20 || sy > H + 20) continue;
        cands.push({ n, sx, sy, pri });
      }
      const shown = pickLabels(cands, labelBudget(width, height));
      c.save();
      c.setTransform(1, 0, 0, 1, 0, 0);
      for (const { n, sx, sy } of shown) {
        const root = n.id === ROOT;
        const found = !!match && match.has(n.id);
        const s = stampOf(n.name, root ? "600" : n.kind === "dir" ? "500" : "400", root ? 13 : n.kind === "dir" ? 11.5 : 10.5, found ? pal.found : n.kind === "file" ? pal.labelFile : pal.labelDir, pal.halo, dpr);
        c.drawImage(s.c, Math.round(sx + (drawn(n, k) * k + 1) * dpr), Math.round(sy - s.h / 2));
      }
      c.restore();
    },
    [data, match, hover, roomy, pal, showDust, width, height],
  );

  const linkColor = useCallback(
    (l: object) => {
      const x = l as MLink;
      const a = endId(x.source),
        b = endId(x.target);
      if (hover && (a === hover || b === hover)) return pal.crossLit;
      return match && !match.has(a) && !match.has(b) ? pal.crossDim : pal.cross;
    },
    [match, hover, pal],
  );

  return (
    <div
      ref={boxRef}
      className="absolute inset-0"
      onPointerMove={onMove}
      onPointerLeave={() => {
        dustHover.current = null;
        say();
      }}
    >
      <ForceGraph2D
        // @ts-expect-error the ref type of the wrapper is the method set above
        ref={fgRef}
        graphData={armed ? graph : EMPTY}
        width={width}
        height={height}
        nodeRelSize={1}
        nodeVal={(n: object) => (n as MNode).r ** 2}
        nodeLabel={() => ""}
        nodeCanvasObject={paint}
        nodeCanvasObjectMode={() => "replace"}
        nodePointerAreaPaint={area}
        onRenderFramePre={under}
        onRenderFramePost={labels}
        linkColor={linkColor}
        linkWidth={0.9}
        linkCurvature={0.22}
        linkDirectionalArrowLength={() => 6 / zoomK.current}
        linkDirectionalArrowRelPos={1}
        linkDirectionalArrowColor={() => pal.cross}
        d3AlphaDecay={0.03}
        d3AlphaMin={0.004}
        d3VelocityDecay={0.38}
        warmupTicks={budget.warmup}
        cooldownTicks={budget.cooldown}
        cooldownTime={8000}
        minZoom={0.03}
        maxZoom={20}
        showPointerCursor={(o: object | undefined) => !!o}
        onEngineTick={() => moved.current++}
        onEngineStop={() => {
          moved.current++;
          if (autoFit.current) fgRef.current?.zoomToFit(reduced ? 0 : 450, 40, fitFilter(data));
          onSettled?.(positions(data));
        }}
        onNodeDrag={() => moved.current++}
        onNodeDragEnd={() => onSettled?.(positions(data))}
        onNodeHover={(n) => {
          libHover.current = n ? (n as MNode).id : null;
          if (libHover.current) dustHover.current = null;
          say();
        }}
        onNodeClick={(n) => onPick((n as MNode).id)}
        onBackgroundClick={(e: MouseEvent) => {
          const id = dustUnder(e.offsetX, e.offsetY);
          if (id) onPick(id);
        }}
      />
    </div>
  );
}
