// Pure helpers of the files map's drawing (src/lib/files/mapdata.ts, src/components/files/StarMap*.tsx), kept free of React and the
// renderers so node --test can check them (tests/files-layout.test.mjs):
//   - seeding: a deterministic radial first place (2D: sub-folders fanned out in their parent's direction; 3D: in a cone around it), files on
//     their spokes. The folder tree is seeded at the rest length of its springs, so the layout settles in few ticks.
//   - files that are only dots ("dust") are not simulated at all: they sit on their spoke around their folder (dustAt).
//   - level of detail: how many labels fit a screen, which win; when the 3D glow (bloom) is worth its cost.
//   - a grid for pointer hit-testing of thousands of dots, the remembered positions per project, the 3D wheel step that flies through.

const TAU = Math.PI * 2;
const GOLDEN = 2.399963229728653; // the golden angle

/** A stable number in [0, 1) from a string (FNV-1a). */
export function hash01(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

/**
 * The place of the i-th of n files around its folder in 2D: [angle, distance]. Evenly spread spokes of one length; a crowded folder (> 24
 * files) mixes lengths between about half and the full spoke (spread evenly over the area), so it fills in as a round puff instead of a ring.
 */
export function spokeSlot(i, n, spoke, turn = 0) {
  const a = turn + (i / Math.max(1, n)) * TAU;
  if (n <= 24) return [a, spoke];
  const f = (i * 0.6180339887) % 1; // golden-ratio steps: neighbours get different lengths
  return [a, spoke * Math.sqrt(0.3 + 0.7 * f)];
}

/** The i-th of n directions spread evenly over a sphere (a Fibonacci spiral), turned by `turn` so folders do not all share one pattern. */
export function sphereDir(i, n, turn) {
  const y = n <= 1 ? 0 : 1 - (2 * (i + 0.5)) / n;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const a = i * GOLDEN + turn;
  return [Math.cos(a) * r, y, Math.sin(a) * r];
}

/** The place of the i-th of n files around its folder in 3D: [dx, dy, dz, length]; a ball, not a shell, once there are more than 12. */
export function spokeSlot3(i, n, spoke, turn = 0) {
  const [x, y, z] = sphereDir(i, n, turn);
  const g = ((i * 0.6180339887) % 1) * 0.9;
  return [x, y, z, n <= 12 ? spoke : spoke * Math.cbrt(0.17 + 0.83 * g)];
}

/** The rest length of the spring between a folder and its parent (the room both puffs need plus a gap). */
export const springLength = (p, c, dims) => (dims === 3 ? (p.ext + c.ext) * 0.85 + 24 : p.ext + c.ext + 30);

/** The j-th of m directions in a cone of half-angle `spread` around the unit vector `axis` (Fibonacci over the spherical cap). */
export function coneDir(j, m, axis, spread, turn) {
  const c = 1 - (1 - Math.cos(Math.min(Math.PI, spread))) * (m <= 1 ? 0 : (j + 0.5) / m);
  const s = Math.sqrt(Math.max(0, 1 - c * c));
  const a = j * GOLDEN + turn;
  // a frame around the axis
  const [ax, ay, az] = axis;
  const hx = Math.abs(ax) < 0.9 ? 1 : 0, hy = hx ? 0 : 1;
  let ux = ay * 0 - az * hy, uy = az * hx - ax * 0, uz = ax * hy - ay * hx; // axis x helper
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ay * uz - az * uy, vy = az * ux - ax * uz, vz = ax * uy - ay * ux;
  const k1 = Math.cos(a) * s, k2 = Math.sin(a) * s;
  return [ax * c + ux * k1 + vx * k2, ay * c + uy * k1 + vy * k2, az * c + uz * k1 + vz * k2];
}

/**
 * Pure: the first place of every node, deterministic. `nodes` carry { id, kind, parent, ext, spoke }; `kids`: Map id -> child ids; `prev`:
 * Map id -> [x, y(, z)] of places already known (they win; their new children are fanned out around them). Files get `slot` (2D) or `slot3`
 * (3D) for their spoke. Sets x, y (and z in 3D) on every node.
 */
export function seedLayout(nodes, kids, { dims = 2, prev = new Map(), root = "." } = {}) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const set = (n, p) => {
    n.x = p[0];
    n.y = p[1];
    if (dims === 3) n.z = p[2] ?? 0;
  };
  const place = (id, pos, dir, spread) => {
    const n = byId.get(id);
    const known = prev.get(id);
    set(n, known && known.length >= dims ? known : pos);
    const ks = kids.get(id) ?? [];
    const files = [], dirs = [];
    for (const k of ks) (byId.get(k)?.kind === "file" ? files : dirs).push(k);
    const turn = hash01(id) * TAU;
    files.forEach((k, i) => {
      const f = byId.get(k);
      if (dims === 3) f.slot3 = spokeSlot3(i, files.length, n.spoke, turn);
      else f.slot = spokeSlot(i, files.length, n.spoke, turn);
      const was = prev.get(k);
      if (was && was.length >= dims) set(f, was);
      else dustAt(f, n, dims);
    });
    dirs.forEach((k, j) => {
      const c = byId.get(k);
      const d = springLength(n, c, dims);
      if (dims === 3) {
        const u = coneDir(j, dirs.length, dir, spread, turn);
        place(k, [n.x + u[0] * d, n.y + u[1] * d, n.z + u[2] * d], u, Math.max(0.35, Math.min(Math.PI * 0.45, (spread / Math.sqrt(Math.max(1, dirs.length))) * 1.5)));
      } else {
        const a = dirs.length === 1 ? dir : dir - spread / 2 + (spread * (j + 0.5)) / dirs.length;
        place(k, [n.x + Math.cos(a) * d, n.y + Math.sin(a) * d], a, Math.min(Math.PI * 0.9, (spread / Math.max(1, dirs.length)) * 1.6));
      }
    });
  };
  if (byId.has(root)) place(root, dims === 3 ? [0, 0, 0] : [0, 0], dims === 3 ? [0, 0, 1] : 0, dims === 3 ? Math.PI : TAU);
  // nodes the tree walk did not reach (their parent was filtered out): near the middle
  for (const n of nodes) if (n.x == null) set(n, prev.get(n.id) ?? (dims === 3 ? [0, 0, 0] : [0, 0]));
}

/** Puts a file on its spoke around its folder `p` (a dust dot is never simulated; a simulated file is snapped there each tick). */
export function dustAt(f, p, dims) {
  if (p.x == null || p.y == null) return;
  if (dims === 3) {
    const s = f.slot3;
    if (!s) return;
    f.x = p.x + s[0] * s[3];
    f.y = p.y + s[1] * s[3];
    f.z = (p.z ?? 0) + s[2] * s[3];
  } else {
    const s = f.slot;
    if (!s) return;
    f.x = p.x + Math.cos(s[0]) * s[1];
    f.y = p.y + Math.sin(s[0]) * s[1];
  }
}

/**
 * The simulation's ticks by size. Only folders cost (files are not simulated), so the estimate is per folder. Without remembered places a few
 * warm-up ticks run before the first frame (at most ~24 ms), the rest one per frame; with them the map is already in place: a short settle.
 * prefers-reduced-motion: no animation, so the whole budget is warm-up.
 */
export function tickPlan({ dirs, stars, cached = false, reduced = false }) {
  const per = 0.004 * dirs + 0.001 * stars + 0.02; // ms per tick, measured roughly
  if (cached) return { warmup: reduced ? 20 : 0, cooldown: reduced ? 0 : 40 };
  if (reduced) return { warmup: Math.max(30, Math.min(300, Math.floor(160 / per))), cooldown: 0 };
  const warmup = Math.max(0, Math.min(120, Math.floor(24 / per)));
  return { warmup, cooldown: Math.max(80, 260 - warmup) };
}

/** How many labels a map of w x h CSS pixels can show without becoming a wall of text. */
export const labelBudget = (w, h) => Math.round(Math.max(24, Math.min(260, (w * h) / 6500)));

/** The labels that win: highest `pri` first, at most `budget` (stable for equal priorities). */
export function pickLabels(cands, budget) {
  if (cands.length <= budget) return cands;
  return cands
    .map((c, i) => [c, i])
    .sort((a, b) => b[0].pri - a[0].pri || a[1] - b[1])
    .slice(0, budget)
    .map((x) => x[0]);
}

/**
 * The priority of a label in the flat map, or -1 when it is not shown at this zoom `k`. Hovered and found first, then the root, then
 * folders by size (a small deep folder only once its puff is more than a speck), then files whose folder is zoomed in far enough (`roomy`).
 */
export function labelPri({ kind, isRoot, top, files = 0, ext = 0, k, hover, found, searching, fewFound, roomy }) {
  if (hover) return 1e9;
  if (found) return kind === "dir" || fewFound ? 1e8 + files : -1;
  if (searching) return -1;
  if (isRoot) return 1e7;
  if (kind === "dir") return !top && ext * k < 9 ? -1 : 1e4 + files;
  return roomy ? 1 : -1;
}

/** The 3D labels: hovered or found ones, the root and the biggest folders always; the others when the camera is near; at most `max`, nearest first. */
export function pick3DLabels(cands, max = 48) {
  const forced = cands.filter((c) => c.forced);
  const rest = cands.filter((c) => !c.forced && c.near).sort((a, b) => a.dist - b.dist);
  return [...forced, ...rest.slice(0, Math.max(0, max - forced.length))];
}

/** The moving sparks on a doc link in 3D: on every link of a map with a few of them; on a busy map only on the hovered node's links. */
export const sparksOn = ({ links, lit, reduced = false }) => !reduced && (links <= 150 || !!lit);

/** The 3D view may stop drawing: nothing turns, settles or flies, no spark moves, and nobody touched it for `quiet` ms. */
export const canSleep = ({ rotating, settling, sparks, busyUntil = 0, lastInput, now, quiet = 2000 }) => !rotating && !settling && !sparks && now >= busyUntil && now - lastInput >= quiet;

/** The 3D glow: dark theme only, and only while the map is small and the frame rate holds (it costs a few full-screen passes per frame). */
export const bloomOn = ({ dark, nodes, fps = null }) => !!dark && nodes <= 1500 && (fps == null || fps >= 40);

/** A uniform grid over points { id, x, y } for "which dot is under the pointer" without scanning thousands. */
export function buildGrid(points, cell) {
  const m = new Map();
  for (const p of points) {
    if (p.x == null || p.y == null || !Number.isFinite(p.x)) continue;
    const k = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
    const b = m.get(k);
    if (b) b.push(p);
    else m.set(k, [p]);
  }
  return { cell, m };
}

/** The id of the point nearest to (x, y) within `r`, or null. */
export function gridNearest(g, x, y, r) {
  const c = g.cell;
  let best = null, bd = r * r;
  for (let i = Math.floor((x - r) / c); i <= Math.floor((x + r) / c); i++)
    for (let j = Math.floor((y - r) / c); j <= Math.floor((y + r) / c); j++) {
      const b = g.m.get(`${i},${j}`);
      if (!b) continue;
      for (const p of b) {
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        if (d <= bd) {
          bd = d;
          best = p.id;
        }
      }
    }
  return best;
}

export const POS_PREFIX = "laneDeck.fmapPos:";
const POS_INDEX = `${POS_PREFIX}index`;

/** The storage key of a project's remembered places in one view. */
export const posKey = (pid, view, docsOnly = false) => `${POS_PREFIX}${pid}:${view}${docsOnly ? ":docs" : ""}`;

/**
 * Remembers places (Map id -> [x, y(, z)]) under `key` in `storage` (localStorage), rounded; only the last `max` keys are kept (oldest
 * dropped first, also when the storage is full). Never throws.
 */
export function savePositions(storage, key, pos, { max = 8, now = Date.now() } = {}) {
  try {
    const p = [];
    for (const [id, v] of pos) if (v.every(Number.isFinite)) p.push([id, ...v.map((x) => Math.round(x * 10) / 10)]);
    const body = JSON.stringify({ v: 1, at: now, p });
    let idx = [];
    try {
      idx = JSON.parse(storage.getItem(POS_INDEX) ?? "[]");
    } catch {
      idx = [];
    }
    if (!Array.isArray(idx)) idx = [];
    idx = idx.filter((k) => k !== key);
    idx.push(key);
    while (idx.length > max) storage.removeItem(idx.shift());
    for (let tries = 0; tries < 4; tries++) {
      try {
        storage.setItem(key, body);
        break;
      } catch {
        if (idx.length <= 1) return false; // full, and nothing else to drop
        storage.removeItem(idx.shift());
      }
    }
    storage.setItem(POS_INDEX, JSON.stringify(idx));
    return true;
  } catch {
    return false;
  }
}

/** The remembered places under `key`, or null. Never throws. */
export function loadPositions(storage, key) {
  try {
    const j = JSON.parse(storage.getItem(key) ?? "null");
    if (!j || j.v !== 1 || !Array.isArray(j.p)) return null;
    const m = new Map();
    for (const [id, ...v] of j.p) if (typeof id === "string" && v.length >= 2 && v.every(Number.isFinite)) m.set(id, v);
    return m;
  } catch {
    return null;
  }
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);

/**
 * One wheel (or pinch) step of the 3D camera, as plain vectors. `ray`: the unit direction from the camera through the pointer; `dy` the wheel
 * delta in pixels (negative = in). Far from the orbit target the step zooms towards the point under the pointer (camera and target scale
 * together around it, so that point stays put and the orbit centre follows it). Once the camera is within `near` of its target, both move
 * together along the ray ("fly through"): the cloud can be crossed to any side. Zooming out never goes past `far`. -> { cam, target }
 */
export function wheelStep(cam, target, ray, dy, { near, far, fly }) {
  const f = Math.exp(-Math.max(-600, Math.min(600, dy)) * 0.0015);
  const off = sub(target, cam);
  const d = len(off) || 1e-6;
  const view = [off[0] / d, off[1] / d, off[2] / d];
  const cos = Math.max(0.2, dot(ray, view));
  const P = add(cam, ray, d / cos); // the point under the pointer at the target's depth
  const scale = (s) => ({ cam: add(P, sub(cam, P), s), target: add(P, sub(target, P), s) });
  if (f < 1) return scale(Math.min(1 / f, Math.max(1, far / d))); // out
  if (d / f >= near) return scale(1 / f); // in, still far
  // close: fly, both move along the ray by a step that grows with the zoom factor
  const step = Math.log(f) * fly;
  return { cam: add(cam, ray, step), target: add(target, ray, step) };
}
