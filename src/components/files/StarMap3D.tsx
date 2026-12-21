"use client";
// The files map in 3D (react-force-graph-3d: three.js + d3-force-3d), the same data as the flat star map (StarMap.tsx): folders are glowing
// spheres sized by how many files they hold, files are small dots on spokes around them, tree lines are pale, doc links are orange with a
// small arrow and moving sparks. In the dark theme an UnrealBloomPass makes a small map glow (off for big maps or a low frame rate); in the
// light theme there is no bloom and the nodes are dark on the light card. The camera frames the map once it has settled and turns slowly
// until the user touches it (neither with prefers-reduced-motion). Loaded on demand (next/dynamic) by FilesMap, only when 3D is chosen.
// Navigation: left drag orbits, right or middle drag pans, the wheel (or a trackpad pinch) zooms towards the pointer and, once close,
// keeps flying through the cloud with the orbit centre (layout.mjs wheelStep). With `fly` on, W A S D / the arrow keys move (Q / E or
// Page Up / Down: up and down, Shift: faster) and a drag looks around.
// Speed: the library only simulates and draws the folders, docs and link ends (data.stars) and the doc links. The other files are one
// Points cloud (one draw call; a dot never shrinks under 2 px), every tree line is in two LineSegments buffers (folders, files); the dust is
// picked by projecting it on pointer moves. The drawing sleeps while nothing moves (layout.mjs canSleep). Folder labels are made only when they are shown (the biggest folders, the near ones, hovered or found ones, at most 48).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D from "react-force-graph-3d";
import * as THREE from "three";
import SpriteText from "three-spritetext";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { useTheme } from "@/context/ThemeContext";
import { endId, placeDust, positions, tickBudget, ROOT, type MapApi, type MapData, type MLink, type MNode } from "@/lib/files/mapdata";
import { configureForces3, fitFilter3, folderBox3 } from "@/lib/files/mapdata3d";
import { bloomOn, canSleep, pick3DLabels, sparksOn, wheelStep } from "@/lib/files/layout.mjs";

/** The 3D colours for one theme, as sRGB numbers (converted once to the working space). `bg` is the card surface the map sits on. */
type Pal = { dark: boolean; bg: string; file: Rgb; dir: Rgb; found: Rgb; cross: string; edgeDir: string; edgeFile: string; dim: string; label: string };
type Rgb = [number, number, number];
// bg: the app's card over the page, opaque (the scene background cannot be translucent): --card on --page in globals.css
const DARK: Pal = { dark: true, bg: "#081425", file: [105, 148, 205], dir: [235, 245, 255], found: [255, 209, 102], cross: "rgba(255,146,48,0.9)", edgeDir: "rgba(196,214,255,0.4)", edgeFile: "rgba(176,204,255,0.2)", dim: "rgba(170,200,255,0.05)", label: "rgba(240,247,255,0.96)" };
const LIGHT: Pal = { dark: false, bg: "#f9fbfd", file: [51, 65, 85], dir: [31, 41, 55], found: [180, 83, 9], cross: "rgba(234,88,12,0.9)", edgeDir: "rgba(100,116,139,0.55)", edgeFile: "rgba(100,116,139,0.32)", dim: "rgba(100,116,139,0.08)", label: "rgba(17,24,39,0.96)" };

type Controls = {
  autoRotate: boolean;
  autoRotateSpeed: number;
  rotateSpeed: number;
  target: THREE.Vector3;
  mouseButtons: { LEFT?: THREE.MOUSE | null; MIDDLE?: THREE.MOUSE | null; RIGHT?: THREE.MOUSE | null };
  update: () => void;
  addEventListener: (e: string, f: () => void) => void;
  removeEventListener: (e: string, f: () => void) => void;
  dispatchEvent: (e: { type: string }) => void;
};
type Fg = {
  d3Force: (n: string, f?: unknown) => unknown;
  cameraPosition: (p: { x: number; y: number; z: number }, look?: { x: number; y: number; z: number }, ms?: number) => unknown;
  pauseAnimation: () => unknown;
  resumeAnimation: () => unknown;
  postProcessingComposer: () => { addPass: (p: unknown) => void; removePass: (p: unknown) => void };
  controls: () => Controls;
  camera: () => THREE.PerspectiveCamera;
  scene: () => THREE.Scene;
  renderer: () => THREE.WebGLRenderer;
};
type Extra = { __threeObj?: THREE.Object3D; label?: SpriteText; halo?: THREE.Sprite; core?: THREE.Mesh };
type Props = {
  data: MapData;
  match: Set<string> | null;
  hover: string | null;
  reduced: boolean;
  cached: boolean;
  fly: boolean;
  width: number;
  height: number;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
  onReady: (api: MapApi | null) => void;
  onSettled?: (pos: Map<string, number[]>) => void;
};

const EMPTY = { nodes: [], links: [] };
const fileGeo = new THREE.SphereGeometry(1, 8, 6);
/** The dust: round points of a world size that never shrink under `uMin` pixels (a dot stays a dot from afar, as in the flat map). */
const DUST_VERT = `
uniform float uSize;
uniform float uScale;
uniform float uMin;
attribute float aScale;
attribute vec3 aColor;
varying vec3 vColor;
void main() {
  vColor = aColor;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = max(uMin, uSize * aScale * uScale / max(0.001, -mv.z));
}`;
const DUST_FRAG = `
uniform float uOpacity;
varying vec3 vColor;
void main() {
  float d = length(gl_PointCoord - 0.5);
  if (d > 0.5) discard;
  gl_FragColor = vec4(vColor, uOpacity * (1.0 - smoothstep(0.3, 0.5, d)));
  #include <colorspace_fragment>
}`;
const dirGeo = new THREE.SphereGeometry(1, 24, 16);
const tmp = new THREE.Vector3();
const tint = (c: Rgb) => new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace); // sRGB numbers, converted to the working space
const lighter = (c: Rgb, t: number): Rgb => [c[0] + (255 - c[0]) * t, c[1] + (255 - c[1]) * t, c[2] + (255 - c[2]) * t];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const hexRgb = (h: string): Rgb => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
/** `rgba(r,g,b,a)` -> [rgb, alpha]. */
const rgba = (c: string): [Rgb, number] => {
  const m = /rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(c);
  return m ? [[+m[1], +m[2], +m[3]], +m[4]] : [[255, 255, 255], 1];
};
/** World radius of a dot in 3D: folders grow with their size, files are small but big enough to hit. */
const fileR = 1.1;
const dirR = (n: MNode) => n.r * 1.35;

/** A soft round glow (white in the middle, clear at the edge), tinted per state through a shared sprite material. */
function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d")!;
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.25, "rgba(255,255,255,0.45)");
  g.addColorStop(0.6, "rgba(255,255,255,0.12)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
function ringTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d")!;
  x.strokeStyle = "#fff";
  x.lineWidth = 7;
  x.beginPath();
  x.arc(64, 64, 54, 0, 6.2832);
  x.stroke();
  return new THREE.CanvasTexture(c);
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

const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
};

export default function StarMap3D({ data, match, hover, reduced, cached, fly, width, height, onHover, onPick, onReady, onSettled }: Props) {
  const { dark } = useTheme();
  const pal = useMemo(() => (dark ? DARK : LIGHT), [dark]);
  const fgRef = useRef<Fg | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<((ms: number) => void) | null>(null);
  const state = useRef({ pal, match, hover, fly });
  state.current = { pal, match, hover, fly };
  const own = useRef({
    autoFit: true,
    radius: 300,
    lowFps: false,
    // sleeping: the drawing stops while nothing moves (layout.mjs canSleep); any input, change or flight wakes it
    asleep: false,
    hidden: false,
    settling: true,
    lastInput: 0,
    busyUntil: 0,
    glow: null as THREE.Texture | null,
    ringTex: null as THREE.Texture | null,
    bloom: null as UnrealBloomPass | null,
    out: null as OutputPass | null,
    hoverRing: null as THREE.Sprite | null,
    mats: new Map<string, THREE.Material>(),
    dust: null as THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> | null,
    dirLines: null as THREE.LineSegments | null,
    fileLines: null as THREE.LineSegments | null,
  });
  const libHover = useRef<string | null>(null);
  const dustHover = useRef<string | null>(null);
  const said = useRef<string | null>(null);
  const graph = useMemo(() => ({ nodes: data.stars, links: data.links }), [data]);
  const budget = useMemo(() => tickBudget(data, reduced, cached), [data, reduced, cached]);
  // the forces are set on an empty drawing first, then the data comes in: the first (warm-up) ticks already use them
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!fgRef.current) return;
    configureForces3(fgRef.current);
    setArmed(true);
  }, []);
  // progressive: the folders and docs first, the dust on the first idle moment after (then it stays, also when the data is read again)
  const [showDust, setShowDust] = useState(false);
  useEffect(() => {
    if (!armed || showDust) return;
    return whenIdle(() => setShowDust(true));
  }, [armed, showDust]);

  // the biggest folders keep their label from afar; the others show it once the camera is near
  const bigDirs = useMemo(() => new Set(data.stars.filter((n) => n.kind === "dir").sort((a, b) => (b.files ?? 0) - (a.files ?? 0)).slice(0, 12).map((n) => n.id)), [data]);

  const say = useCallback(() => {
    const id = libHover.current ?? dustHover.current;
    if (id === said.current) return;
    said.current = id;
    onHover(id);
  }, [onHover]);
  /** Draw again (after an input or a change); `busyMs`: keep drawing that long (a camera flight). */
  const wake = useCallback((busyMs = 0) => {
    const o = own.current;
    const now = performance.now();
    o.lastInput = now;
    o.busyUntil = Math.max(o.busyUntil, now + busyMs);
    if (o.asleep && !o.hidden) {
      o.asleep = false;
      fgRef.current?.resumeAnimation();
    }
  }, []);

  const mat = useCallback((c: Rgb, op: number) => {
    const key = `${c[0] | 0},${c[1] | 0},${c[2] | 0},${op}`;
    let m = own.current.mats.get(key);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ color: tint(c), transparent: op < 1, opacity: op, depthWrite: op >= 1 });
      own.current.mats.set(key, m);
    }
    return m as THREE.MeshBasicMaterial;
  }, []);
  /** A folder sphere: lit a little (so it reads as a sphere) and glowing from inside in the dark theme. */
  const hub = useCallback((c: Rgb, op: number, glow: number) => {
    const key = `h${c[0] | 0},${c[1] | 0},${c[2] | 0},${op},${glow}`;
    let m = own.current.mats.get(key) as THREE.MeshLambertMaterial | undefined;
    if (!m) {
      m = new THREE.MeshLambertMaterial({ color: tint(c), emissive: tint(c), emissiveIntensity: glow, transparent: op < 1, opacity: op, depthWrite: op >= 1 });
      own.current.mats.set(key, m);
    }
    return m;
  }, []);
  /** The halo of a folder: one shared sprite material per look (normal, found, dimmed) and theme. */
  const haloMat = useCallback((pal: Pal, kind: "n" | "f" | "d") => {
    const o = own.current;
    const key = `g${pal.dark ? 1 : 0}${kind}`;
    let m = o.mats.get(key) as THREE.SpriteMaterial | undefined;
    if (!m) {
      o.glow ??= glowTexture();
      m = new THREE.SpriteMaterial({ map: o.glow, transparent: true, depthWrite: false });
      m.color = tint(kind === "f" ? pal.found : pal.dark ? [140, 190, 255] : pal.dir);
      m.blending = pal.dark ? THREE.AdditiveBlending : THREE.NormalBlending;
      m.opacity = kind === "d" ? 0.03 : pal.dark ? 0.38 : 0.1;
      o.mats.set(key, m);
    }
    return m;
  }, []);

  /** A folder's label, made the first time it is shown. */
  const labelOf = useCallback((n: MNode & Extra) => {
    if (n.label) return n.label;
    const g = n.__threeObj;
    if (!g) return null;
    const r = dirR(n);
    const lbl = new SpriteText(n.name, 6 + Math.min(6, r * 0.5), state.current.pal.label);
    lbl.fontFace = "ui-sans-serif, system-ui, sans-serif";
    lbl.fontWeight = "600";
    lbl.userData.aspect = lbl.scale.x / lbl.scale.y;
    lbl.userData.ink = state.current.pal.label;
    lbl.position.y = r + 6;
    (lbl.material as THREE.SpriteMaterial).depthWrite = false;
    (lbl.material as THREE.SpriteMaterial).depthTest = false; // a label is never hidden behind the dots of its own folder
    lbl.renderOrder = 10;
    g.add(lbl);
    n.label = lbl;
    return lbl;
  }, []);

  /** Which folder labels show, and their size (about the same on screen from far away and from close by). */
  const placeLabels = useCallback(() => {
    const { pal, match, hover } = state.current;
    const cam = fgRef.current?.camera();
    if (!cam) return;
    const cands: { n: MNode & Extra; forced: boolean; near: boolean; dist: number }[] = [];
    for (const n of data.stars) {
      if (n.kind !== "dir") continue;
      const ex = n as MNode & Extra;
      const found = !!match && match.has(n.id);
      const dim = !!match && !found;
      const dist = cam.position.distanceTo(tmp.set(n.x ?? 0, n.y ?? 0, n.z ?? 0));
      const forced = n.id === hover || found || ((n.id === ROOT || bigDirs.has(n.id)) && !dim);
      const near = !dim && dist < n.ext * 7 + 60;
      if (forced || near) cands.push({ n: ex, forced, near, dist });
      else if (ex.label) ex.label.visible = false;
    }
    const shown = new Set(pick3DLabels(cands, 48).map((c) => c.n));
    for (const { n, dist } of cands) {
      if (!shown.has(n)) {
        if (n.label) n.label.visible = false;
        continue;
      }
      const lb = labelOf(n);
      if (!lb) continue;
      lb.visible = true;
      const th = Math.max(2.5, Math.min(40, dist * 0.02));
      lb.scale.set(th * (lb.userData.aspect as number), th, 1); // the scale, not textHeight: that setter would draw the text again
      lb.position.y = dirR(n) * 1.1 + th * 0.7 + 2;
      if (lb.userData.ink !== pal.label) {
        lb.userData.ink = pal.label;
        lb.color = pal.label; // also draws the text again: only when the theme changed
      }
    }
  }, [data, bigDirs, labelOf]);

  /** The dust and the tree lines follow the folders (after ticks and drags). */
  const placeBuffers = useCallback(() => {
    const o = own.current;
    placeDust(data);
    if (o.dust) {
      const pos = o.dust.geometry.getAttribute("position") as THREE.BufferAttribute;
      const sc = o.dust.geometry.getAttribute("aScale") as THREE.BufferAttribute;
      const a = pos.array as Float32Array;
      const s = sc.array as Float32Array;
      const match = state.current.match;
      data.dust.forEach((n, i) => {
        a[i * 3] = n.x ?? 0;
        a[i * 3 + 1] = n.y ?? 0;
        a[i * 3 + 2] = n.z ?? 0;
        s[i] = match?.has(n.id) ? 1.8 : 1;
      });
      pos.needsUpdate = true;
      sc.needsUpdate = true;
    }
    for (const ln of [o.dirLines, o.fileLines]) {
      if (!ln) continue;
      const list = ln.userData.nodes as MNode[];
      const a = (ln.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      list.forEach((n, i) => {
        const p = data.byId.get(n.parent!)!;
        const j = i * 6;
        a[j] = p.x ?? 0;
        a[j + 1] = p.y ?? 0;
        a[j + 2] = p.z ?? 0;
        a[j + 3] = n.x ?? 0;
        a[j + 4] = n.y ?? 0;
        a[j + 5] = n.z ?? 0;
      });
      (ln.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
    }
  }, [data]);

  /** Colours, dimming and labels for the current theme and search: set on the objects, no rebuild. */
  const look = useCallback(() => {
    const { pal, match } = state.current;
    const o = own.current;
    const fg = fgRef.current;
    // set as a Color object (not through the prop): the post-processing chain then converts it to the screen colour space once, not twice
    if (fg) fg.scene().background = new THREE.Color(pal.bg);
    for (const n of data.stars) {
      const ex = n as MNode & Extra;
      const obj = ex.__threeObj;
      if (!obj) continue;
      const found = !!match && match.has(n.id);
      const dim = !!match && !found;
      if (n.kind === "file") {
        (obj as THREE.Mesh).material = mat(found ? pal.found : pal.file, dim ? (pal.dark ? 0.12 : 0.2) : 0.9);
        obj.scale.setScalar(fileR * (found ? 1.8 : 1));
      } else {
        const col = found ? pal.found : pal.dir;
        if (ex.core) ex.core.material = hub(pal.dark ? lighter(col, 0.15) : col, dim ? 0.18 : 1, pal.dark ? 0.7 : 0.15);
        if (ex.halo) ex.halo.material = haloMat(pal, found ? "f" : dim ? "d" : "n");
      }
    }
    // the dust: a colour per dot (dimming mixes towards the background: one material for all)
    if (o.dust) {
      const bg = hexRgb(pal.bg);
      const c = new THREE.Color();
      const col = o.dust.geometry.getAttribute("aColor") as THREE.BufferAttribute;
      const a = col.array as Float32Array;
      const plain = pal.dark ? lighter(pal.file, 0.2) : pal.file;
      data.dust.forEach((n, i) => {
        const found = !!match && match.has(n.id);
        const rgb = found ? pal.found : match ? mix(pal.file, bg, pal.dark ? 0.85 : 0.8) : plain;
        c.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);
        a[i * 3] = c.r;
        a[i * 3 + 1] = c.g;
        a[i * 3 + 2] = c.b;
      });
      col.needsUpdate = true;
      o.dust.material.uniforms.uOpacity.value = 0.95;
    }
    for (const [ln, edge] of [
      [o.dirLines, pal.edgeDir],
      [o.fileLines, pal.edgeFile],
    ] as const) {
      if (!ln) continue;
      const [rgb, a] = rgba(match ? pal.dim : edge);
      const m = ln.material as THREE.LineBasicMaterial;
      m.color = tint(rgb);
      m.opacity = a;
    }
    placeBuffers();
    placeLabels();
    // the bloom: dark theme, a small map and a frame rate that holds (layout.mjs bloomOn)
    if (o.bloom) o.bloom.enabled = bloomOn({ dark: pal.dark, nodes: data.nodes.length, fps: o.lowFps ? 0 : null });
  }, [data, mat, hub, haloMat, placeBuffers, placeLabels]);

  const makeNode = useCallback(
    (nd: object) => {
      const n = nd as MNode & Extra;
      if (n.kind === "file") {
        const m = new THREE.Mesh(fileGeo, mat(state.current.pal.file, 0.9));
        m.scale.setScalar(fileR);
        return m;
      }
      const g = new THREE.Group();
      const r = dirR(n);
      const core = new THREE.Mesh(dirGeo, hub(state.current.pal.dir, 1, 0.7));
      core.scale.setScalar(r);
      g.add(core);
      const halo = new THREE.Sprite(haloMat(state.current.pal, "n"));
      halo.scale.setScalar(r * 3.6);
      g.add(halo);
      n.core = core;
      n.halo = halo;
      n.label = undefined; // made when first shown (placeLabels)
      return g;
    },
    [mat, hub, haloMat],
  );

  // a ring around the hovered node
  const placeRing = useCallback(() => {
    const sp = own.current.hoverRing;
    const id = state.current.hover;
    if (!sp) return;
    const n = id ? data.byId.get(id) : undefined;
    if (!n || n.x == null) {
      sp.visible = false;
      return;
    }
    sp.visible = true;
    sp.position.set(n.x, n.y ?? 0, n.z ?? 0);
    sp.scale.setScalar((n.kind === "dir" ? dirR(n) * 2.6 : fileR * 5) + 2);
  }, [data]);

  // theme and search: colours everywhere; hover: only the ring and the labels
  useEffect(() => {
    look();
    wake();
  }, [pal, match, look, wake]);
  useEffect(() => {
    placeRing();
    placeLabels();
    wake();
  }, [hover, placeRing, placeLabels, wake]);
  // a new layout settles: keep drawing until the engine stops
  useEffect(() => {
    own.current.settling = true;
    wake();
  }, [data, wake]);

  // the dot size of the dust follows the height of the view
  useEffect(() => {
    const fg = fgRef.current;
    const d = own.current.dust;
    if (!fg || !d) return;
    d.material.uniforms.uScale.value = (height * fg.renderer().getPixelRatio()) / (2 * Math.tan((fg.camera().fov * Math.PI) / 360));
  }, [height]);

  // the dust and the tree lines: one Points cloud and two LineSegments, rebuilt with the data
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !armed) return;
    const scene = fg.scene();
    const o = own.current;
    const made: THREE.Object3D[] = [];
    const lines = (nodes: MNode[]) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(nodes.length * 6), 3).setUsage(THREE.DynamicDrawUsage));
      const ln = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ transparent: true, depthWrite: false }));
      ln.userData.nodes = nodes;
      ln.frustumCulled = false;
      scene.add(ln);
      made.push(ln);
      return ln;
    };
    const hasParent = (n: MNode) => n.parent != null && data.byId.has(n.parent);
    o.dirLines = lines(data.stars.filter((n) => n.kind === "dir" && hasParent(n)));
    o.fileLines = lines(data.nodes.filter((n) => n.kind === "file" && hasParent(n) && (n.star || showDust)));
    if (showDust && data.dust.length) {
      const n = data.dust.length;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute("aScale", new THREE.BufferAttribute(new Float32Array(n).fill(1), 1).setUsage(THREE.DynamicDrawUsage));
      const cam = fg.camera();
      const material = new THREE.ShaderMaterial({
        vertexShader: DUST_VERT,
        fragmentShader: DUST_FRAG,
        transparent: true,
        depthWrite: false,
        uniforms: {
          uSize: { value: fileR * 2 },
          uScale: { value: (height * fg.renderer().getPixelRatio()) / (2 * Math.tan((cam.fov * Math.PI) / 360)) },
          uMin: { value: 2 * fg.renderer().getPixelRatio() },
          uOpacity: { value: 0.95 },
        },
      });
      const pts = new THREE.Points(geo, material);
      pts.frustumCulled = false;
      scene.add(pts);
      made.push(pts);
      o.dust = pts;
    }
    look();
    return () => {
      for (const m of made) {
        scene.remove(m);
        const mesh = m as THREE.Mesh;
        mesh.geometry?.dispose();
        (mesh.material as THREE.Material)?.dispose();
      }
      o.dust = o.dirLines = o.fileLines = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, armed, showDust]);

  // set-up once the graph element exists: bloom, orbit controls, ring, the page's buttons
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !armed) return;
    const o = own.current;
    const scene = fg.scene();
    o.ringTex ??= ringTexture();
    const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: o.ringTex, color: 0xffffff, transparent: true, opacity: 0.7, depthTest: false }));
    ring.renderOrder = 20;
    ring.visible = false;
    scene.add(ring);
    o.hoverRing = ring;
    try {
      const composer = fg.postProcessingComposer();
      const bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.7, 0.55, 0.72);
      bloom.enabled = bloomOn({ dark: state.current.pal.dark, nodes: data.nodes.length });
      composer.addPass(bloom);
      const out = new OutputPass(); // the colour space of the screen: without it the bloom lifts the whole background
      composer.addPass(out);
      o.bloom = bloom;
      o.out = out;
    } catch {
      // no post-processing: the map is still drawn, only without the glow
    }
    const ctl = fg.controls();
    ctl.autoRotate = !reduced && !state.current.fly && o.autoFit; // not again once the user has moved the view (new data comes in later)
    ctl.autoRotateSpeed = 0.4;
    ctl.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    const stop = () => {
      ctl.autoRotate = false;
      o.autoFit = false;
    };
    ctl.addEventListener("start", stop);
    let lastLabels = 0;
    const labels = () => {
      const now = performance.now();
      if (now - lastLabels < 100) return; // the camera moves every frame while it turns: labels follow a few times a second
      lastLabels = now;
      placeLabels();
    };
    ctl.addEventListener("change", labels);
    // frame the map: the camera keeps its direction and moves back until the (trimmed) bounding sphere fits the view
    const frame = (ms: number) => {
      const keep = fitFilter3(data);
      const pts = data.nodes.filter((n) => n.x != null && keep(n));
      if (!pts.length) return;
      const c = new THREE.Vector3();
      for (const n of pts) c.add(tmp.set(n.x!, n.y!, n.z ?? 0));
      c.divideScalar(pts.length);
      let rad = 1;
      for (const n of pts) rad = Math.max(rad, tmp.set(n.x!, n.y!, n.z ?? 0).distanceTo(c) + n.r);
      o.radius = rad;
      const cam = fg.camera();
      const fovV = (cam.fov * Math.PI) / 180;
      const fovH = 2 * Math.atan(Math.tan(fovV / 2) * cam.aspect);
      let d = (rad / Math.sin(Math.min(fovV, fovH) / 2)) * 1.06; // the bounding sphere fits: a safe first distance
      const dir = cam.position.clone().sub(ctl.target);
      if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
      dir.normalize();
      // a map is rarely round: bring the camera closer until the real points (as the camera sees them) nearly touch the edge
      const probe = cam.clone();
      const step = Math.max(1, Math.floor(pts.length / 1500)); // a sample is enough to measure
      for (let i = 0; i < 4; i++) {
        probe.position.set(c.x + dir.x * d, c.y + dir.y * d, c.z + dir.z * d);
        probe.lookAt(c);
        probe.updateMatrixWorld(true);
        probe.updateProjectionMatrix();
        let m = 0;
        for (let j = 0; j < pts.length; j += step) {
          const n = pts[j];
          tmp.set(n.x!, n.y!, n.z ?? 0).project(probe);
          m = Math.max(m, Math.abs(tmp.x), Math.abs(tmp.y));
        }
        if (!(m > 0.01)) break;
        d = Math.max(rad * 0.3, d * Math.min(1.1, m / 0.72));
      }
      dir.multiplyScalar(d);
      wake(ms + 300);
      fg.cameraPosition({ x: c.x + dir.x, y: c.y + dir.y, z: c.z + dir.z }, { x: c.x, y: c.y, z: c.z }, ms);
    };
    frameRef.current = frame;
    onReady({
      fit: () => frame(reduced ? 0 : 700),
      focus: (id) => {
        const box = folderBox3(data, id);
        if (!box) return;
        stop();
        const cam = fg.camera();
        const to = new THREE.Vector3(box.x, box.y, box.z);
        const dir = cam.position.clone().sub(to);
        if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
        dir.normalize().multiplyScalar(Math.max(55, box.radius * 2.6 + 14));
        wake(1200);
        fg.cameraPosition({ x: box.x + dir.x, y: box.y + dir.y, z: box.z + dir.z }, { x: box.x, y: box.y, z: box.z }, reduced ? 0 : 900);
      },
      zoomBy: (f) => {
        stop();
        const cam = fg.camera();
        const t = ctl.target;
        const v = cam.position.clone().sub(t).multiplyScalar(1 / f);
        wake(600);
        fg.cameraPosition({ x: t.x + v.x, y: t.y + v.y, z: t.z + v.z }, t, reduced ? 0 : 250);
      },
      // the tab is hidden: no drawing at all until it comes back
      pause: () => {
        o.hidden = true;
        fg.pauseAnimation();
      },
      resume: () => {
        o.hidden = false;
        o.asleep = false;
        fg.resumeAnimation();
        wake();
      },
    });
    // sleep while nothing moves (layout.mjs canSleep): no turning, no settling, no sparks, no flight, no input for two seconds
    const linked = new Set(data.links.flatMap((l) => [endId(l.source), endId(l.target)]));
    const nap = window.setInterval(() => {
      if (o.asleep || o.hidden) return;
      const h = state.current.hover;
      const sparks = !reduced && data.links.length > 0 && sparksOn({ links: data.links.length, lit: !!h && linked.has(h) });
      if (canSleep({ rotating: ctl.autoRotate, settling: o.settling, sparks, busyUntil: o.busyUntil, lastInput: o.lastInput, now: performance.now() })) {
        o.asleep = true;
        fg.pauseAnimation();
      }
    }, 500);
    look();
    placeRing();
    // remembered places are final: frame at once; a map that is still settling is framed again shortly after, unless the user moved the view
    const early = window.setTimeout(() => o.autoFit && frame(0), cached ? 0 : 900);
    // the frame rate while the glow is on and drawing: below 40 fps for two seconds in a row, the glow goes (layout.mjs bloomOn);
    // while the glow is off the meter only looks again once a second
    let raf = 0,
      idle = 0,
      count = 0,
      since = performance.now(),
      slow = 0;
    const meter = (t: number) => {
      raf = 0;
      if (o.lowFps) return;
      if (!o.bloom?.enabled || document.hidden || o.asleep) {
        count = 0;
        idle = window.setTimeout(() => {
          since = performance.now();
          raf = requestAnimationFrame(meter);
        }, 1000);
        return;
      }
      count++;
      if (t - since >= 1000) {
        const fps = (count * 1000) / (t - since);
        slow = fps < 40 ? slow + 1 : 0;
        if (slow >= 2) {
          o.lowFps = true;
          o.bloom.enabled = false;
        }
        count = 0;
        since = t;
      }
      raf = requestAnimationFrame(meter);
    };
    raf = requestAnimationFrame(meter);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(idle);
      window.clearTimeout(early);
      window.clearInterval(nap);
      if (o.asleep) {
        o.asleep = false;
        fg.resumeAnimation();
      }
      ctl.removeEventListener("start", stop);
      ctl.removeEventListener("change", labels);
      scene.remove(ring);
      (ring.material as THREE.Material).dispose();
      o.hoverRing = null;
      if (o.bloom) {
        const comp = fg.postProcessingComposer();
        comp.removePass(o.bloom);
        if (o.out) comp.removePass(o.out);
        o.bloom.dispose();
        o.out?.dispose();
        o.bloom = o.out = null;
      }
      onReady(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, reduced, armed]);

  // the wheel and pinch: towards the pointer, and through the cloud once close (layout.mjs wheelStep); OrbitControls never sees the wheel
  useEffect(() => {
    const box = boxRef.current;
    const fg = fgRef.current;
    if (!box || !fg || !armed) return;
    const ray = new THREE.Vector3();
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      wake();
      const ctl = fg.controls();
      const cam = fg.camera();
      ctl.dispatchEvent({ type: "start" }); // cancels a camera flight, stops the turning and the automatic framing
      const r = box.getBoundingClientRect();
      ray.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1), 0.5).unproject(cam).sub(cam.position).normalize();
      let dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      if (e.ctrlKey) dy *= 4; // a trackpad pinch: small steps
      const R = Math.max(50, own.current.radius);
      const s = wheelStep(cam.position.toArray() as [number, number, number], ctl.target.toArray() as [number, number, number], ray.toArray() as [number, number, number], dy, { near: Math.max(10, R * 0.05), far: R * 8, fly: R * 0.5 });
      cam.position.fromArray(s.cam);
      ctl.target.fromArray(s.target);
      ctl.update();
      ctl.dispatchEvent({ type: "change" });
      ctl.dispatchEvent({ type: "end" });
    };
    box.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => box.removeEventListener("wheel", onWheel, { capture: true });
  }, [armed, wake]);

  // fly: W A S D / arrows move, Q / E (Page Up / Down) up and down, Shift faster; the orbit centre stays just ahead, so a drag looks around
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || !armed || !fly) return;
    const ctl = fg.controls();
    const cam = fg.camera();
    ctl.dispatchEvent({ type: "start" });
    const fwd = new THREE.Vector3().subVectors(ctl.target, cam.position);
    const R = Math.max(50, own.current.radius);
    const ahead = Math.max(10, R * 0.05);
    if (fwd.length() > ahead) {
      ctl.target.copy(cam.position).addScaledVector(fwd.normalize(), ahead);
      ctl.update();
    }
    const down = new Set<string>();
    const KEYS = new Set(["w", "a", "s", "d", "q", "e", "arrowup", "arrowdown", "arrowleft", "arrowright", "pageup", "pagedown", "shift"]);
    let raf = 0,
      last = 0;
    const right = new THREE.Vector3(),
      up = new THREE.Vector3(),
      move = new THREE.Vector3();
    const step = (t: number) => {
      const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
      last = t;
      fwd.subVectors(ctl.target, cam.position).normalize();
      right.crossVectors(fwd, cam.up).normalize();
      up.crossVectors(right, fwd).normalize();
      move.set(0, 0, 0);
      if (down.has("w") || down.has("arrowup")) move.add(fwd);
      if (down.has("s") || down.has("arrowdown")) move.sub(fwd);
      if (down.has("d") || down.has("arrowright")) move.add(right);
      if (down.has("a") || down.has("arrowleft")) move.sub(right);
      if (down.has("e") || down.has("pageup")) move.add(up);
      if (down.has("q") || down.has("pagedown")) move.sub(up);
      if (move.lengthSq() > 0) {
        move.normalize().multiplyScalar(R * 0.45 * (down.has("shift") ? 3 : 1) * dt);
        cam.position.add(move);
        ctl.target.add(move);
        ctl.update();
        ctl.dispatchEvent({ type: "change" });
      }
      raf = down.size ? requestAnimationFrame(step) : 0;
      if (!raf) last = 0;
    };
    const onDown = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (typing(e) || e.altKey || e.ctrlKey || e.metaKey || !KEYS.has(k)) return;
      e.preventDefault();
      down.add(k);
      wake();
      if (!raf) raf = requestAnimationFrame(step);
    };
    const onUp = (e: KeyboardEvent) => down.delete(e.key.toLowerCase());
    const clear = () => down.clear();
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", clear);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", clear);
    };
  }, [fly, armed, wake]);

  /** The dust dot under the pointer: the points projected on the screen, the nearest to the camera within a few pixels. */
  const pending = useRef<{ x: number; y: number } | null>(null);
  const touch = useRef(false);
  const pick = useCallback(
    (px: number, py: number) => {
      const fg = fgRef.current;
      if (!fg || !own.current.dust || libHover.current) return null;
      const cam = fg.camera();
      const m = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
      const R2 = (touch.current ? 14 : 6) ** 2;
      let best: string | null = null,
        bw = Infinity;
      for (const n of data.dust) {
        const x = n.x ?? 0,
          y = n.y ?? 0,
          z = n.z ?? 0;
        const w = m[3] * x + m[7] * y + m[11] * z + m[15];
        if (w <= 0.1 || w >= bw) continue;
        const sx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * 0.5 * width;
        const sy = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * 0.5 * height;
        if ((sx - px) ** 2 + (sy - py) ** 2 <= R2) {
          best = n.id;
          bw = w;
        }
      }
      return best;
    },
    [data, width, height],
  );
  const onMove = useCallback(
    (e: React.PointerEvent) => {
      touch.current = e.pointerType === "touch";
      wake();
      if (e.buttons) return; // orbiting or panning: no picking
      const r = e.currentTarget.getBoundingClientRect();
      const first = !pending.current;
      pending.current = { x: e.clientX - r.left, y: e.clientY - r.top };
      if (!first) return;
      requestAnimationFrame(() => {
        const p = pending.current;
        pending.current = null;
        if (!p) return;
        const id = pick(p.x, p.y);
        if (id !== dustHover.current) {
          dustHover.current = id;
          if (boxRef.current) boxRef.current.style.cursor = id ? "pointer" : "";
          say();
        }
      });
    },
    [pick, say, wake],
  );

  const linkColor = useCallback(
    (l: object) => {
      const k = l as MLink;
      const { pal, match } = state.current;
      const a = endId(k.source),
        b = endId(k.target);
      return match && !match.has(a) && !match.has(b) ? rgbaDim(pal.cross, 0.2) : pal.cross;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pal, match],
  );
  // sparks on every doc link of a small map; on a busy one only on the hovered node's links (layout.mjs sparksOn)
  const particles = useCallback(
    (l: object) => {
      const k = l as MLink;
      const lit = !!hover && (endId(k.source) === hover || endId(k.target) === hover);
      return sparksOn({ links: data.links.length, lit, reduced }) ? 2 : 0;
    },
    [reduced, hover, data],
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
      <ForceGraph3D
        // @ts-expect-error the ref type of the wrapper is the method set above
        ref={fgRef}
        graphData={armed ? graph : EMPTY}
        width={width}
        height={height}
        backgroundColor={pal.bg}
        showNavInfo={false}
        controlType="orbit"
        nodeLabel={() => ""}
        nodeThreeObject={makeNode}
        nodeThreeObjectExtend={false}
        linkColor={linkColor}
        linkWidth={0.7}
        linkOpacity={1}
        linkResolution={4}
        linkCurvature={0}
        linkDirectionalArrowLength={3}
        linkDirectionalArrowRelPos={1}
        linkDirectionalArrowColor={() => pal.cross}
        linkDirectionalParticles={particles}
        linkDirectionalParticleSpeed={0.006}
        linkDirectionalParticleWidth={1.2}
        linkDirectionalParticleColor={() => pal.cross}
        d3AlphaDecay={0.035}
        d3AlphaMin={0.004}
        d3VelocityDecay={0.4}
        warmupTicks={budget.warmup}
        cooldownTicks={budget.cooldown}
        cooldownTime={7000}
        onEngineTick={() => {
          placeBuffers();
          placeRing();
        }}
        onEngineStop={() => {
          own.current.settling = false;
          wake();
          look();
          placeRing();
          if (own.current.autoFit) frameRef.current?.(reduced ? 0 : 700);
          onSettled?.(positions(data));
        }}
        onNodeHover={(n) => {
          libHover.current = n ? (n as MNode).id : null;
          if (libHover.current) dustHover.current = null;
          say();
        }}
        onNodeClick={(n) => onPick((n as MNode).id)}
        onBackgroundClick={() => {
          if (dustHover.current) onPick(dustHover.current);
        }}
        onNodeDrag={() => {
          placeBuffers();
          placeRing();
        }}
        onNodeDragEnd={() => onSettled?.(positions(data))}
      />
    </div>
  );
}

/** An `rgba(r,g,b,a)` string with its alpha multiplied by `f`. */
function rgbaDim(c: string, f: number) {
  const m = /rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(c);
  return m ? `rgba(${m[1]},${m[2]},${m[3]},${(+m[4] * f).toFixed(2)})` : c;
}
