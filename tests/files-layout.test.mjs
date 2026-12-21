// The files map's pure client helpers (src/lib/files/layout.mjs): deterministic seeding in 2D and 3D, the dust on its spokes, the tick
// plan, the label and glow rules, the hit-testing grid, the remembered places, and the 3D wheel step that flies through the cloud.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bloomOn,
  buildGrid,
  canSleep,
  coneDir,
  dustAt,
  gridNearest,
  hash01,
  labelBudget,
  labelPri,
  loadPositions,
  pick3DLabels,
  pickLabels,
  posKey,
  savePositions,
  seedLayout,
  sparksOn,
  spokeSlot,
  spokeSlot3,
  springLength,
  tickPlan,
  wheelStep,
} from "../src/lib/files/layout.mjs";

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));

/** A small tree: root with two folders, one with three files and a sub-folder. */
function tree() {
  const n = (id, kind, parent, ext = 10, spoke = 8) => ({ id, kind, parent, ext, spoke });
  const nodes = [n(".", "dir", null, 12), n("src", "dir", "."), n("docs", "dir", "."), n("src/a.ts", "file", "src"), n("src/b.ts", "file", "src"), n("src/c.ts", "file", "src"), n("src/ui", "dir", "src", 6)];
  const kids = new Map([
    [".", ["src", "docs"]],
    ["src", ["src/a.ts", "src/b.ts", "src/c.ts", "src/ui"]],
  ]);
  return { nodes, kids, by: (list, id) => list.find((x) => x.id === id) };
}

test("hash01 and the spokes: stable, in range, a crowded folder fills in as a puff", () => {
  assert.equal(hash01("src/api"), hash01("src/api"));
  assert.ok(hash01("x") >= 0 && hash01("x") < 1);
  assert.deepEqual(spokeSlot(0, 10, 8, 0), [0, 8]);
  for (let i = 0; i < 100; i++) {
    const [, d] = spokeSlot(i, 100, 10);
    assert.ok(d >= 10 * Math.sqrt(0.3) - 1e-9 && d <= 10);
    const s = spokeSlot3(i, 100, 10, 1);
    assert.ok(near(Math.hypot(s[0], s[1], s[2]), 1, 1e-9), "a unit direction");
    assert.ok(s[3] > 0 && s[3] <= 10);
  }
});

test("seedLayout 2D: deterministic, folders at the springs' rest length, files on their spokes, known places kept", () => {
  const a = tree(), b = tree();
  seedLayout(a.nodes, a.kids, { dims: 2 });
  seedLayout(b.nodes, b.kids, { dims: 2 });
  assert.deepEqual(a.nodes.map((n) => [n.x, n.y]), b.nodes.map((n) => [n.x, n.y]), "the same input, the same map");
  const root = a.by(a.nodes, "."), src = a.by(a.nodes, "src"), ui = a.by(a.nodes, "src/ui"), f = a.by(a.nodes, "src/a.ts");
  assert.deepEqual([root.x, root.y], [0, 0]);
  assert.ok(near(dist(root, src), springLength(root, src, 2)));
  assert.ok(near(dist(src, ui), springLength(src, ui, 2)));
  assert.ok(near(dist(src, f), f.slot[1]));
  const c = tree();
  seedLayout(c.nodes, c.kids, { dims: 2, prev: new Map([["src", [500, -200]]]) });
  const src2 = c.by(c.nodes, "src");
  assert.deepEqual([src2.x, src2.y], [500, -200], "a remembered place wins");
  assert.ok(near(dist(src2, c.by(c.nodes, "src/ui")), springLength(src2, c.by(c.nodes, "src/ui"), 2)), "its new children are fanned out around it");
});

test("seedLayout 3D: z is set, sub-folders in a cone around their parent's direction, files on 3D spokes", () => {
  const a = tree();
  seedLayout(a.nodes, a.kids, { dims: 3 });
  for (const n of a.nodes) assert.ok(Number.isFinite(n.z), `${n.id} has a z`);
  const root = a.by(a.nodes, "."), src = a.by(a.nodes, "src"), ui = a.by(a.nodes, "src/ui"), f = a.by(a.nodes, "src/b.ts");
  assert.ok(near(dist(root, src), springLength(root, src, 3)));
  assert.ok(near(dist(src, ui), springLength(src, ui, 3)));
  assert.ok(near(dist(src, f), f.slot3[3]));
  // a cone keeps its directions within the spread
  const axis = [0, 0, 1];
  for (let j = 0; j < 9; j++) {
    const u = coneDir(j, 9, axis, 0.5, 0.3);
    assert.ok(near(Math.hypot(...u), 1, 1e-9));
    assert.ok(u[2] >= Math.cos(0.5) - 1e-9);
  }
});

test("dustAt: a file sits on its spoke around its folder, wherever the folder goes", () => {
  const p = { x: 10, y: 20, z: 30 };
  const f2 = { slot: [Math.PI / 2, 5] };
  dustAt(f2, p, 2);
  assert.ok(near(f2.x, 10) && near(f2.y, 25));
  const f3 = { slot3: [0, 0, 1, 4] };
  dustAt(f3, p, 3);
  assert.deepEqual([f3.x, f3.y, f3.z], [10, 20, 34]);
});

test("tickPlan: remembered places skip the warm-up; a big map warms up less; reduced motion has no animation", () => {
  assert.deepEqual(tickPlan({ dirs: 300, stars: 400, cached: true }), { warmup: 0, cooldown: 40 });
  const small = tickPlan({ dirs: 20, stars: 30 });
  const big = tickPlan({ dirs: 3000, stars: 4000 });
  assert.ok(small.warmup >= big.warmup);
  assert.ok(big.warmup * (0.004 * 3000 + 0.001 * 4000 + 0.02) <= 25, "the warm-up stays within a frame or two");
  assert.equal(tickPlan({ dirs: 300, stars: 400, reduced: true }).cooldown, 0);
});

test("labels: a budget by screen size, the winners by priority", () => {
  assert.equal(labelBudget(100, 100), 24);
  assert.equal(labelBudget(10000, 10000), 260);
  const base = { kind: "dir", isRoot: false, top: false, files: 10, ext: 20, k: 1, hover: false, found: false, searching: false, fewFound: false, roomy: false };
  assert.equal(labelPri({ ...base, hover: true }), 1e9);
  assert.ok(labelPri({ ...base, found: true, searching: true }) > labelPri({ ...base, isRoot: true }));
  assert.equal(labelPri({ ...base, searching: true }), -1, "while searching only the found ones");
  assert.equal(labelPri({ ...base, ext: 5, k: 1 }), -1, "a small deep folder is a speck from afar");
  assert.ok(labelPri({ ...base, ext: 5, k: 1, top: true }) > 0, "a top folder always");
  assert.ok(labelPri({ ...base, files: 100 }) > labelPri({ ...base, files: 3 }), "bigger folders first");
  assert.equal(labelPri({ ...base, kind: "file", roomy: false }), -1);
  assert.equal(labelPri({ ...base, kind: "file", roomy: true }), 1);
  assert.equal(labelPri({ ...base, kind: "file", found: true, searching: true, fewFound: false }), -1, "many found files: no labels");
  const c = [{ id: "a", pri: 1 }, { id: "b", pri: 5 }, { id: "c", pri: 5 }, { id: "d", pri: 3 }];
  assert.deepEqual(pickLabels(c, 3).map((x) => x.id), ["b", "c", "d"]);
  assert.equal(pickLabels(c, 10), c);
  const l3 = pick3DLabels([{ id: "f", forced: true, near: false, dist: 900 }, { id: "n2", forced: false, near: true, dist: 50 }, { id: "n1", forced: false, near: true, dist: 10 }, { id: "far", forced: false, near: false, dist: 5 }], 2);
  assert.deepEqual(l3.map((x) => x.id), ["f", "n1"]);
});

test("glow, sparks and sleep: the rules of the 3D view", () => {
  assert.equal(bloomOn({ dark: true, nodes: 800 }), true);
  assert.equal(bloomOn({ dark: false, nodes: 800 }), false);
  assert.equal(bloomOn({ dark: true, nodes: 5000 }), false, "a big map: no bloom");
  assert.equal(bloomOn({ dark: true, nodes: 800, fps: 25 }), false, "a slow frame rate: no bloom");
  assert.equal(sparksOn({ links: 40, lit: false }), true);
  assert.equal(sparksOn({ links: 400, lit: false }), false);
  assert.equal(sparksOn({ links: 400, lit: true }), true);
  assert.equal(sparksOn({ links: 40, lit: true, reduced: true }), false);
  const calm = { rotating: false, settling: false, sparks: false, busyUntil: 0, lastInput: 0, now: 5000 };
  assert.equal(canSleep(calm), true);
  assert.equal(canSleep({ ...calm, rotating: true }), false);
  assert.equal(canSleep({ ...calm, settling: true }), false);
  assert.equal(canSleep({ ...calm, lastInput: 4000 }), false, "touched a moment ago");
  assert.equal(canSleep({ ...calm, busyUntil: 6000 }), false, "a camera flight is under way");
});

test("grid: the nearest dot within the radius, none outside it", () => {
  const pts = [];
  for (let i = 0; i < 2000; i++) pts.push({ id: `p${i}`, x: (i % 50) * 3, y: Math.floor(i / 50) * 3 });
  pts.push({ id: "bad", x: NaN, y: 0 });
  const g = buildGrid(pts, 8);
  assert.equal(gridNearest(g, 30.4, 60.2, 2), "p1010");
  assert.equal(gridNearest(g, -40, -40, 3), null);
  assert.equal(gridNearest(buildGrid([], 8), 0, 0, 5), null);
});

test("remembered places: round trip, only the last few projects kept, a full storage and bad data never throw", () => {
  const mem = new Map();
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const key = posKey("demo-app", "3d");
  assert.equal(key, "laneDeck.fmapPos:demo-app:3d");
  assert.ok(savePositions(storage, key, new Map([["src", [1.234, 5.678, -9.01]], ["bad", [NaN, 1]]])));
  assert.deepEqual([...loadPositions(storage, key)], [["src", [1.2, 5.7, -9]]]);
  for (let i = 0; i < 10; i++) savePositions(storage, posKey(`p${i}`, "2d"), new Map([["x", [i, i]]]), { max: 3 });
  assert.equal(loadPositions(storage, posKey("p0", "2d")), null, "the oldest are dropped");
  assert.ok(loadPositions(storage, posKey("p9", "2d")));
  // full: the oldest other entries go until it fits
  let room = 1;
  const tight = { ...storage, setItem: (k, v) => { if (k.includes(":big") && room-- > 0) throw new Error("QuotaExceededError"); mem.set(k, String(v)); } };
  assert.ok(savePositions(tight, posKey("big", "2d"), new Map([["x", [1, 1]]]), { max: 8 }));
  assert.ok(loadPositions(storage, posKey("big", "2d")));
  mem.set(key, "{ not json");
  assert.equal(loadPositions(storage, key), null);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
  assert.equal(loadPositions(broken, key), null);
  assert.equal(savePositions(broken, key, new Map([["x", [1, 1]]])), false);
});

test("wheelStep: far away it zooms towards the pointer; close it flies through, past the old centre; out stops at `far`", () => {
  const o = { near: 20, far: 4000, fly: 400 };
  const cam = [0, 0, 1000], target = [0, 0, 0];
  // the pointer a little to the right: the point under it (at the target's depth) stays on the ray
  const ray = (() => { const v = [0.1, 0, -1]; const l = Math.hypot(...v); return v.map((x) => x / l); })();
  const s = wheelStep(cam, target, ray, -100, o);
  const d0 = Math.hypot(...cam.map((x, i) => x - target[i])), d1 = Math.hypot(...s.cam.map((x, i) => x - s.target[i]));
  assert.ok(d1 < d0, "closer to the orbit centre");
  assert.ok(s.target[0] > 0, "the centre moves towards the pointer");
  const P = [100, 0, 0]; // the pointer's point at the target's depth
  const toP = (c) => { const v = P.map((x, i) => x - c[i]); const l = Math.hypot(...v); return v.map((x) => x / l); };
  assert.ok(toP(s.cam).every((x, i) => near(x, toP(cam)[i], 1e-9)), "that point is still under the pointer");
  // close: camera and centre move together along the ray, and keep going
  let c = [0, 0, 15], t = [0, 0, 0];
  const fwd = [0, 0, -1];
  for (let i = 0; i < 10; i++) ({ cam: c, target: t } = wheelStep(c, t, fwd, -100, o));
  assert.ok(c[2] < -100, "past the old centre, through the cloud");
  assert.ok(near(c[2] - t[2], 15, 1e-6), "the orbit centre travels along, just ahead");
  // out: never beyond `far`
  let oc = [0, 0, 1000], ot = [0, 0, 0];
  for (let i = 0; i < 50; i++) ({ cam: oc, target: ot } = wheelStep(oc, ot, [0, 0, -1], 300, o));
  assert.ok(Math.hypot(...oc.map((x, i) => x - ot[i])) <= o.far + 1e-6);
});
