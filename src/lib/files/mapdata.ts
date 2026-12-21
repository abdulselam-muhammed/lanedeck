// The files map's data and layout rules (src/components/files/StarMap.tsx draws it in 2D, StarMap3D.tsx in 3D): the node/link lists from the
// server's tree, a deterministic radial first place (src/lib/files/layout.mjs seedLayout: folders on a sparse tree, each folder's files on
// short spokes around it), and the forces that keep that shape. Only folders are simulated: springs between a folder and its parent folder,
// and repulsion between folders (d3's many-body, given the folders only). A file never pulls on anything: it sits on its spoke around its
// folder. Most files are only dots ("dust"): the drawing places and draws them in batches and the force engine never sees them. The few
// files the engine does see ("stars": docs and the ends of doc links, which carry hover cards, labels and the orange links) are snapped to
// their spoke every tick. Cross links (a doc linking to another tracked path) are drawn but pull on nothing.
import { baseName, isDoc, type Tree, type TreeNode } from "@/lib/git/tree";
import { dustAt, seedLayout, tickPlan } from "@/lib/files/layout.mjs";

export { spokeSlot } from "@/lib/files/layout.mjs";
export const ROOT = ".";
/** What the drawing offers to the page (the buttons, the search). */
export type MapApi = { fit: () => void; focus: (id: string) => void; zoomBy: (f: number) => void; pause: () => void; resume: () => void };
export type MNode = TreeNode & {
  name: string;
  r: number;
  spoke: number;
  ext: number;
  nFiles: number;
  star: boolean; // simulated and drawn by the graph library (folders, docs, link ends); dust otherwise
  slot?: [number, number];
  slot3?: [number, number, number, number];
  x?: number;
  y?: number;
  z?: number;
  fx?: number;
  fy?: number;
  fz?: number;
  vx?: number;
  vy?: number;
  vz?: number;
};
export type MLink = { source: string | MNode; target: string | MNode; kind: "cross" };
/** `nodes`: all; `stars`: what the graph library simulates and draws; `dust`: the other files (drawn in batches); `links`: the doc links. */
export type MapData = { nodes: MNode[]; stars: MNode[]; dust: MNode[]; links: MLink[]; byId: Map<string, MNode>; kids: Map<string, string[]>; dims: 2 | 3 };

export const endId = (e: string | MNode) => (typeof e === "object" ? e.id : e);

/** The world radius of a dot: files are small, folders a little bigger with their size (log scale), the root the biggest. */
export function dotRadius(n: Pick<TreeNode, "kind" | "files" | "parent">): number {
  if (n.kind === "file") return 1.2;
  if (n.parent == null) return 5.5;
  return Math.min(5, 2.4 + 0.42 * Math.log2(1 + (n.files ?? 0)));
}

/** The spoke length of a folder's files: grows slowly with how many files sit directly in it, so a 300-file folder is a round puff. */
export const spokeLength = (direct: number) => 7 + 1.7 * Math.sqrt(direct);

/**
 * The map data from the server's tree. `docsOnly` keeps the folders and the markdown files. `prev` keeps the places of nodes already laid
 * out (a reload, or the places remembered from the last visit); new nodes get a radial first place near their parent. `dims`: 2 or 3.
 */
export function buildMap(tree: Tree, rootName: string, docsOnly: boolean, prev: Map<string, number[]>, dims: 2 | 3 = 2): MapData {
  const keep = (n: TreeNode) => n.kind === "dir" || !docsOnly || isDoc(n.id);
  const nodes: MNode[] = [];
  const byId = new Map<string, MNode>();
  const kids = new Map<string, string[]>();
  for (const n of tree.nodes) {
    if (!keep(n)) continue;
    const m: MNode = { ...n, name: baseName(n.id) || rootName, r: dotRadius(n), spoke: 0, ext: 0, nFiles: 0, star: n.kind === "dir" || isDoc(n.id) };
    nodes.push(m);
    byId.set(n.id, m);
  }
  for (const m of nodes) if (m.parent != null && byId.has(m.parent)) (kids.get(m.parent) ?? kids.set(m.parent, []).get(m.parent)!).push(m.id);
  for (const m of nodes) {
    if (m.kind !== "dir") continue;
    const ks = kids.get(m.id) ?? [];
    m.nFiles = ks.filter((k) => byId.get(k)!.kind === "file").length;
    m.spoke = spokeLength(m.nFiles);
    m.ext = m.nFiles ? m.spoke + 5 : m.r + 6;
  }
  // the ends are the node objects already: the drawing needs no link force to resolve them (the map has none, see configureForces)
  const links: MLink[] = [];
  for (const l of tree.links ?? []) {
    const a = byId.get(l.from),
      b = byId.get(l.to);
    if (!a || !b || a === b) continue;
    a.star = b.star = true; // the ends of a doc link are drawn by the library, which draws the link
    links.push({ source: a, target: b, kind: "cross" });
  }
  seedLayout(nodes, kids, { dims, prev });
  const stars = nodes.filter((n) => n.star);
  const dust = nodes.filter((n) => !n.star);
  return { nodes, stars, dust, links, byId, kids, dims };
}

/** The place of every simulated node (the dust follows its folder), to carry into the next build or remember for the next visit. */
export function positions(g: MapData | null): Map<string, number[]> {
  const m = new Map<string, number[]>();
  if (g)
    for (const n of g.stars)
      if (n.x != null && n.y != null && Number.isFinite(n.x) && Number.isFinite(n.y)) m.set(n.id, g.dims === 3 ? [n.x, n.y, n.z ?? 0] : [n.x, n.y]);
  return m;
}

/** Puts every dust dot on its spoke around its folder (after the folders moved). */
export function placeDust(g: MapData) {
  for (const f of g.dust) {
    const p = f.parent != null ? g.byId.get(f.parent) : undefined;
    if (p) dustAt(f, p, g.dims);
  }
}

/**
 * A d3 force that snaps every simulated file onto its spoke around its folder each tick (with the folder's velocity, so both move alike):
 * the puffs stay round and even, and the files cost no many-body work. The folders feel nothing from it. A dragged file stays where it is.
 */
export function spokeForce(dims: 2 | 3 = 2) {
  let files: MNode[] = [];
  let byId = new Map<string, MNode>();
  const force = () => {
    for (const f of files) {
      const p = byId.get(f.parent!);
      if (!p || p.x == null || f.fx != null) continue;
      dustAt(f, p, dims);
      f.vx = p.vx ?? 0;
      f.vy = p.vy ?? 0;
      if (dims === 3) f.vz = p.vz ?? 0;
    }
  };
  force.initialize = (nodes: MNode[]) => {
    files = nodes.filter((n) => n.kind === "file" && n.parent != null);
    byId = new Map(nodes.map((n) => [n.id, n]));
  };
  return force;
}

/**
 * A d3 force of springs between each folder and its parent folder, at the room both puffs need plus a gap. Both ends move by half the
 * correction (d3's own link force splits it by link count, so a folder with 300 file links would hardly move and drift far out).
 */
export function treeForce(strength = 0.6) {
  let pairs: [MNode, MNode, number][] = [];
  const force = (alpha: number) => {
    for (const [c, p, dist] of pairs) {
      const dx = c.x! + (c.vx ?? 0) - p.x! - (p.vx ?? 0) || 1e-6,
        dy = c.y! + (c.vy ?? 0) - p.y! - (p.vy ?? 0) || 1e-6;
      const l = Math.hypot(dx, dy);
      const k = ((l - dist) / l) * alpha * strength * 0.5;
      c.vx = (c.vx ?? 0) - dx * k;
      c.vy = (c.vy ?? 0) - dy * k;
      p.vx = (p.vx ?? 0) + dx * k;
      p.vy = (p.vy ?? 0) + dy * k;
    }
  };
  force.initialize = (nodes: MNode[]) => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    pairs = [];
    for (const n of nodes) {
      const p = n.kind === "dir" && n.parent != null ? byId.get(n.parent) : undefined;
      if (p) pairs.push([n, p, p.ext + n.ext + 30]);
    }
  };
  return force;
}

type Charge = ((alpha: number) => void) & {
  initialize?: (nodes: MNode[], ...rest: unknown[]) => void;
  strength: (f: (n: MNode) => number) => Charge;
  distanceMax: (d: number) => Charge;
  theta: (t: number) => Charge;
};

/** The library's many-body force, given the folders only (files carry no charge): its Barnes-Hut tree holds hundreds of points, not thousands. */
export function foldersOnly(inner: Charge) {
  const force = (alpha: number) => inner(alpha);
  force.initialize = (nodes: MNode[], ...rest: unknown[]) => inner.initialize?.(nodes.filter((n) => n.kind === "dir"), ...rest);
  force.inner = inner;
  return force;
}

/** The library's own many-body force, also when it is already wrapped (the forces may be set twice, e.g. by React's strict mode). */
export function chargeOf(fg: { d3Force: (n: string, f?: unknown) => unknown }) {
  const c = fg.d3Force("charge") as (Charge & { inner?: Charge }) | undefined;
  return c?.inner ?? c;
}

/**
 * The forces of the star map (see the top of this file), set BEFORE the data reaches the drawing so its first ticks already use them.
 * There is no link force and no centering (the forces are symmetric, the map does not drift; "fit" frames it). Only folders repel, with
 * the room their puff takes. The spokes come last, so a file follows its folder's final velocity of the tick.
 */
export function configureForces(fg: { d3Force: (n: string, f?: unknown) => unknown }) {
  fg.d3Force("link", null);
  fg.d3Force("center", null);
  const charge = chargeOf(fg);
  charge
    ?.strength((n: MNode) => (n.kind === "dir" ? -(160 + n.ext * n.ext * 0.35) : 0))
    .distanceMax(900)
    .theta(0.9);
  if (charge) fg.d3Force("charge", foldersOnly(charge));
  fg.d3Force("tree", treeForce());
  fg.d3Force("spokes", spokeForce(2));
}

/** Ticks before the first frame and while it settles (layout.mjs tickPlan): only folders cost; remembered places need only a short settle. */
export function tickBudget(g: MapData, reduced: boolean, cached: boolean) {
  return tickPlan({ dirs: g.stars.filter((n) => n.kind === "dir").length, stars: g.stars.length, cached, reduced });
}

/** The middle and reach of a folder with its direct children (for "zoom to this folder"). */
export function folderBox(g: MapData, id: string) {
  const n = g.byId.get(id);
  if (!n || n.x == null || n.y == null) return null;
  let rad = n.r + 4;
  for (const k of g.kids.get(id) ?? []) {
    const m = g.byId.get(k);
    if (m?.x != null && m.y != null && m.kind === "file") rad = Math.max(rad, Math.hypot(m.x - n.x, m.y - n.y) + 4);
  }
  return { x: n.x, y: n.y, radius: rad };
}

/** What "fit" frames: the few nodes flung far out by the layout must not shrink the whole map, so the farthest 2% are left out. */
export function fitFilter(g: MapData): (n: object) => boolean {
  const list = g.nodes.filter((n) => n.x != null && n.y != null);
  if (list.length < 50) return () => true;
  let cx = 0,
    cy = 0;
  for (const n of list) {
    cx += n.x!;
    cy += n.y!;
  }
  cx /= list.length;
  cy /= list.length;
  const d = (n: MNode) => Math.hypot(n.x! - cx, n.y! - cy);
  const sorted = list.map(d).sort((a, b) => a - b);
  const lim = sorted[Math.floor(sorted.length * 0.98)] * 1.1;
  return (n) => {
    const m = n as MNode;
    return m.x == null || d(m) <= lim;
  };
}

/** A link inside a doc (`href` as written) -> the repo path it points at, relative to the doc `from`; null when it is external or leaves the repo. */
export function resolveHref(from: string, href: string): string | null {
  let h = href.trim();
  if (!h || /^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith("//") || h.startsWith("#")) return null;
  h = h.replace(/[?#].*$/, "");
  try {
    h = decodeURIComponent(h);
  } catch {
    /* as written */
  }
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const out: string[] = [];
  for (const s of (h.startsWith("/") ? h : `${dir}/${h}`).split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(s);
  }
  return out.length ? out.join("/") : null;
}
