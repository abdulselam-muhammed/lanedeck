// The files map in 3D (src/components/files/StarMap3D.tsx): the same nodes and links as the flat map (mapdata.ts), with forces that work in
// three dimensions. A folder's files sit on spokes in directions spread evenly over a sphere around it (layout.mjs spokeSlot3: a round puff,
// like the flat map's round one), folders are held apart by springs along the tree and by repulsion between folders only. Doc links
// ("cross") pull on nothing. As in 2D only folders are simulated; files follow their folder.
import { chargeOf, foldersOnly, spokeForce, type MapData, type MNode } from "@/lib/files/mapdata";

export { sphereDir } from "@/lib/files/layout.mjs";

/** A node in the 3D drawing: the flat node, which already carries the third axis. */
export type N3 = MNode;

/** Springs from each folder to its parent folder, at the room both puffs need plus a gap (both ends move by half the correction). */
export function treeForce3(strength = 0.6) {
  let pairs: [N3, N3, number][] = [];
  const force = (alpha: number) => {
    for (const [c, p, dist] of pairs) {
      const dx = c.x! + (c.vx ?? 0) - p.x! - (p.vx ?? 0) || 1e-6,
        dy = c.y! + (c.vy ?? 0) - p.y! - (p.vy ?? 0) || 1e-6,
        dz = (c.z ?? 0) + (c.vz ?? 0) - (p.z ?? 0) - (p.vz ?? 0) || 1e-6;
      const l = Math.hypot(dx, dy, dz);
      const k = ((l - dist) / l) * alpha * strength * 0.5;
      c.vx = (c.vx ?? 0) - dx * k;
      c.vy = (c.vy ?? 0) - dy * k;
      c.vz = (c.vz ?? 0) - dz * k;
      p.vx = (p.vx ?? 0) + dx * k;
      p.vy = (p.vy ?? 0) + dy * k;
      p.vz = (p.vz ?? 0) + dz * k;
    }
  };
  force.initialize = (nodes: N3[]) => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    pairs = [];
    for (const n of nodes) {
      const p = n.kind === "dir" && n.parent != null ? byId.get(n.parent) : undefined;
      if (p) pairs.push([n, p, (p.ext + n.ext) * 0.85 + 24]);
    }
  };
  return force;
}

/** The forces of the 3D map (no link force, no centering; files carry no charge, folders repel with the room their puff takes). */
export function configureForces3(fg: { d3Force: (n: string, f?: unknown) => unknown }) {
  fg.d3Force("link", null);
  fg.d3Force("center", null);
  const charge = chargeOf(fg);
  charge
    ?.strength((n: MNode) => (n.kind === "dir" ? -(120 + n.ext * n.ext * 0.3) : 0))
    .distanceMax(900)
    .theta(0.9);
  if (charge) fg.d3Force("charge", foldersOnly(charge));
  fg.d3Force("tree", treeForce3());
  fg.d3Force("spokes", spokeForce(3));
}

/** Same as the flat map's fit filter, in 3D: the farthest 2% are left out of the framing. */
export function fitFilter3(g: MapData): (n: object) => boolean {
  const list = g.nodes.filter((n) => n.x != null) as N3[];
  if (list.length < 50) return () => true;
  let cx = 0,
    cy = 0,
    cz = 0;
  for (const n of list) {
    cx += n.x!;
    cy += n.y!;
    cz += n.z ?? 0;
  }
  cx /= list.length;
  cy /= list.length;
  cz /= list.length;
  const d = (n: N3) => Math.hypot(n.x! - cx, n.y! - cy, (n.z ?? 0) - cz);
  const sorted = list.map(d).sort((a, b) => a - b);
  const lim = sorted[Math.floor(sorted.length * 0.98)] * 1.1;
  return (n) => (n as N3).x == null || d(n as N3) <= lim;
}

/** The middle and reach of a folder with its direct files, in 3D. */
export function folderBox3(g: MapData, id: string) {
  const n = g.byId.get(id) as N3 | undefined;
  if (!n || n.x == null || n.y == null) return null;
  let rad = n.r + 4;
  for (const k of g.kids.get(id) ?? []) {
    const m = g.byId.get(k) as N3 | undefined;
    if (m?.x != null && m.y != null && m.kind === "file") rad = Math.max(rad, Math.hypot(m.x - n.x, m.y - n.y, (m.z ?? 0) - (n.z ?? 0)) + 4);
  }
  return { x: n.x, y: n.y, z: n.z ?? 0, radius: rad };
}
