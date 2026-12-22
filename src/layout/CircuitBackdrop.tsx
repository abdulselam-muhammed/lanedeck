"use client";
// The page background: thin, low-contrast "circuit traces" (straight runs at 0 / 45 / 90 degrees with corners and a few
// node dots) on the page, in both themes. They are one static SVG path laid out once from a fixed seed in a 1600x1000 box
// that covers the viewport (like background-size: cover), so the server and the client draw the same picture and it
// costs nothing after the first paint. No animation.

/** The layout box the traces are laid out in; the viewport shows its centre, scaled to cover. */
const W = 1600;
const H = 1000;
/** One trace: its corner points, in layout units. */
type Pt = readonly [number, number];

/** A small seeded random generator (mulberry32), so every render lays out the same traces. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The eight directions, 45 degrees apart (dx, dy as unit steps; diagonals keep 45 degrees exactly). */
const DIRS: Pt[] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

/** Lays out the traces: each starts on an edge or inside the box, runs 2 to 5 straight legs and turns 45 or 90
 *  degrees at each corner. Some ends get a node dot. */
function layout(seed = 7): { traces: Pt[][]; nodes: Pt[] } {
  const r = rng(seed);
  const traces: Pt[][] = [];
  const nodes: Pt[] = [];
  const inside = (x: number, y: number) => x > -60 && x < W + 60 && y > -60 && y < H + 60;
  for (let i = 0; i < 26; i++) {
    let x: number, y: number, d: number;
    const side = r();
    if (side < 0.62) {
      // from an edge, heading inwards
      const e = Math.floor(r() * 4);
      if (e === 0) { x = r() * W; y = -20; d = [1, 2, 3][Math.floor(r() * 3)]; }
      else if (e === 1) { x = W + 20; y = r() * H; d = [3, 4, 5][Math.floor(r() * 3)]; }
      else if (e === 2) { x = r() * W; y = H + 20; d = [5, 6, 7][Math.floor(r() * 3)]; }
      else { x = -20; y = r() * H; d = [7, 0, 1][Math.floor(r() * 3)]; }
    } else {
      x = 120 + r() * (W - 240);
      y = 100 + r() * (H - 200);
      d = Math.floor(r() * 8);
    }
    x = Math.round(x);
    y = Math.round(y);
    const pts: Pt[] = [[x, y]];
    const legs = 2 + Math.floor(r() * 4);
    for (let k = 0; k < legs; k++) {
      const [dx, dy] = DIRS[d];
      const len = 90 + Math.round(r() * 330);
      const step = dx && dy ? len / Math.SQRT2 : len;
      x = Math.round(x + dx * step);
      y = Math.round(y + dy * step);
      pts.push([x, y]);
      if (!inside(x, y)) break;
      const turn = r() < 0.8 ? 1 : 2; // mostly 45 degrees, sometimes 90
      d = (d + (r() < 0.5 ? turn : 8 - turn)) % 8;
    }
    if (pts.length > 1) traces.push(pts);
    const end = pts[pts.length - 1];
    if (r() < 0.35 && end[0] > 0 && end[0] < W && end[1] > 0 && end[1] < H) nodes.push(end);
  }
  return { traces, nodes };
}

const LAYOUT = layout();
const PATH_D = LAYOUT.traces.map((t) => "M" + t.map((p) => `${p[0]} ${p[1]}`).join("L")).join("");

export default function CircuitBackdrop() {
  return (
    <div aria-hidden="true" className="circuit-backdrop">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice">
        <path d={PATH_D} />
        {LAYOUT.nodes.map((p, i) => (
          <circle key={i} cx={p[0]} cy={p[1]} r={2.2} />
        ))}
      </svg>
    </div>
  );
}
