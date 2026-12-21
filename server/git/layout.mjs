// The lane layout of a commit graph: PURE, no I/O. Input: commits newest first in `git log --topo-order` order (children before
// parents), each { sha, parents[] }. Output: one row per commit telling a renderer which lane the dot sits in and which lines to draw.
//
// The classic algorithm. `lanes[i]` is the sha lane i is waiting for (the next commit that lane's line must reach), or null (free).
//   * a commit takes the lane that waits for it; no lane waits for it (a branch tip): it opens the first free lane;
//   * its FIRST parent keeps the commit's lane (a straight line down), unless a lane already waits for that parent (two branches
//     that fork from the same commit): then the line bends into that lane, a "branch" edge, and this lane is freed;
//   * every OTHER parent (merges, octopus merges) goes to the lane already waiting for it, else to the first free lane (a "merge" edge);
//   * a root commit frees its lane.
// Every lane keeps its colour for its whole life; a new lane takes the next colour (a small integer, the page maps it to a palette).
//
// Edge geometry, per row (the row's cell runs from the boundary above it to the boundary below it, the dot in the middle):
//   straight  fromLane === toLane. Either a lane that passes by this row (top to bottom), or the dot's own lane down to its first parent.
//   merge     from the dot (at `lane`) down to the boundary below, ending in lane `toLane`: a second (or later) parent.
//   branch    from the dot down to the boundary below, ending in lane `toLane`: the first parent, which is already waited for in
//             another lane (the branch line returns to the lane it forked from). Drawn like a merge; the kind lets a page style it.
// `incoming` is true when a line arrives at the dot from above in its own lane (false for a branch tip).
//
// Paging: layoutGraph(page, { state }) continues from the `state` that the previous call returned, so the rows of page 2 are exactly
// the rows the client would get by laying out pages 1 and 2 together (or just lay out the concatenated list).

/** Colours are small integers 0..PALETTE-1, the same lane keeps the same one. */
export const PALETTE = 12;

/** The empty state, for the first page. */
export const emptyState = () => ({ lanes: [], next: 0 });

/**
 * @param {{ sha: string, parents: string[] }[]} commits
 * @param {{ state?: { lanes: ({sha:string,color:number}|null)[], next: number } }} [opt]
 * @returns {{ rows: { lane: number, color: number, incoming: boolean, edges: { fromLane: number, toLane: number, kind: "straight"|"merge"|"branch", color: number }[] }[], maxLanes: number, state: object }}
 */
export function layoutGraph(commits, opt = {}) {
  const st = opt.state ?? emptyState();
  const lanes = st.lanes.map((l) => (l ? { sha: l.sha, color: l.color } : null));
  let next = st.next;
  const newColor = () => (next++) % PALETTE;
  const firstFree = () => { const i = lanes.indexOf(null); return i === -1 ? lanes.length : i; };
  const rows = [];
  let maxLanes = lanes.length;
  for (const c of commits) {
    const parents = Array.isArray(c.parents) ? c.parents : [];
    const waiting = lanes.findIndex((l) => l && l.sha === c.sha);
    const incoming = waiting !== -1;
    let lane, color;
    if (incoming) { lane = waiting; color = lanes[lane].color; } else { lane = firstFree(); color = newColor(); }
    const edges = [];
    // lanes that pass by
    lanes.forEach((l, i) => { if (l && i !== lane) edges.push({ fromLane: i, toLane: i, kind: "straight", color: l.color }); });
    lanes[lane] = null; // (may extend the array)
    // parents
    parents.forEach((p, k) => {
      const at = lanes.findIndex((l) => l && l.sha === p);
      if (k === 0) {
        if (at === -1) { lanes[lane] = { sha: p, color }; edges.push({ fromLane: lane, toLane: lane, kind: "straight", color }); }
        else edges.push({ fromLane: lane, toLane: at, kind: "branch", color: lanes[at].color });
      } else if (at !== -1) {
        edges.push({ fromLane: lane, toLane: at, kind: "merge", color: lanes[at].color });
      } else {
        const to = firstFree();
        const col = newColor();
        lanes[to] = { sha: p, color: col };
        edges.push({ fromLane: lane, toLane: to, kind: "merge", color: col });
      }
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const used = Math.max(lane + 1, ...edges.map((e) => Math.max(e.fromLane, e.toLane) + 1));
    if (used > maxLanes) maxLanes = used;
    rows.push({ lane, color, incoming, edges });
  }
  return { rows, maxLanes, state: { lanes, next } };
}
