// The Git graph page's data shapes (the /api/p/:p/git/* answers, server/git/graph.mjs) and the small pure helpers it draws with.

export type RefKind = "local" | "remote" | "tag" | "head";
export type GitRef = { name: string; kind: RefKind; current?: boolean };
export type Edge = { fromLane: number; toLane: number; kind: "straight" | "merge" | "branch"; color: number };
export type Row = { lane: number; color: number; incoming: boolean; edges: Edge[] };
export type Commit = { sha: string; parents: string[]; author: string; email: string; date: string; subject: string; refs: GitRef[] };
export type Wip = { staged: number; unstaged: number; untracked: number; conflicted: number };
export type GraphPage = {
  head: { branch: string | null; sha: string | null };
  wip: Wip | null;
  commits: Commit[];
  hasMore: boolean;
  rows?: Row[];
  maxLanes?: number;
};
export type AgentRef = { id: string; title: string };
export type BranchInfo = { name: string; sha: string; date?: string; subject?: string; author?: string; email?: string; upstream?: string; ahead?: number; behind?: number; gone?: boolean; current?: boolean; agents?: AgentRef[] };
export type Branches = { head?: unknown; local: BranchInfo[]; remote: BranchInfo[]; tags: BranchInfo[] };
export type FileChange = { path: string; oldPath?: string; status: string; additions: number; deletions: number; binary: boolean; area?: "staged" | "unstaged" | "untracked" | "conflicted" };
export type CommitDetail = { sha: string; parents: string[]; author: string; email: string; date: string; subject: string; body: string; files: FileChange[]; filesTruncated: boolean };
export type DiffAnswer = { diff: string; truncated: boolean; binary: boolean };
export type WorkArea = "staged" | "unstaged" | "untracked" | "conflicted";
/** One stash (`git stash list`): read only, its detail is the stash commit. */
export type Stash = { sha: string; ref: string; date: string; subject: string };
/** GET /git/changes: the source control panel's files (a file staged and changed again is in two areas) and the stashes. */
export type Changes = { files: (FileChange & { area: WorkArea })[]; filesTruncated: boolean; stashes: Stash[]; stashCount: number };

/** 12 lane colours, mid-tone so they read on both the light and the dark surface. */
export const LANE_COLORS = ["#0ba5ec", "#f79009", "#12b76a", "#7a5af8", "#f04438", "#06aed4", "#ee46bc", "#84cc16", "#e8590c", "#4f7cff", "#14b8a6", "#c026d3"];
export const laneColor = (i: number) => LANE_COLORS[((i % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];

export const ROW_H = 34;
export const LANE_W = 22;
export const MAX_LANE_PX = 264;
/** The author photo on a lane: its diameter (the ring in the lane colour included). */
export const NODE_D = 22;
/** An author picture: url null = none known (initials are drawn). */
export type Avatar = { url: string | null; login: string | null; name: string; bot: boolean };

/** The x of a lane's centre. */
export const laneX = (lane: number) => lane * LANE_W + LANE_W / 2;

/** One edge of a row as an SVG path (the row spans y 0..ROW_H, the dot sits at ROW_H/2), or null when there is nothing to draw. */
export function edgePath(e: Edge, rowLane: number): string | null {
  const mid = ROW_H / 2;
  const x1 = laneX(e.fromLane), x2 = laneX(e.toLane);
  if (e.kind === "straight") {
    if (e.fromLane === rowLane) return `M${x1} ${mid}V${ROW_H}`; // the dot's own line down to its first parent
    return `M${x1} 0V${ROW_H}`; // a lane passing by
  }
  const h = ROW_H - mid;
  // a smooth S from the dot to the target lane: vertical at both ends, so it joins the straight lines of the rows around it
  return `M${x1} ${mid}C${x1} ${mid + h * 0.85} ${x2} ${mid + h * 0.15} ${x2} ${ROW_H}`;
}

/** Strip "origin/" from a remote branch name: "origin/feat-x" -> "feat-x". */
export const shortRemote = (n: string) => n.replace(/^[^/]+\//, "");

/** Does a commit match the search text (subject, author, e-mail or sha prefix)? */
export function matches(c: Commit, q: string): boolean {
  if (!q) return true;
  const s = q.toLowerCase();
  return c.subject.toLowerCase().includes(s) || c.author.toLowerCase().includes(s) || c.email.toLowerCase().includes(s) || c.sha.startsWith(s) || c.refs.some((r) => r.name.toLowerCase().includes(s));
}

/** The window of rows to draw: [start, end) for a scroll position, with some rows of slack on each side. */
export function windowOf(scrollTop: number, viewH: number, total: number, over = 8): [number, number] {
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - over);
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / ROW_H) + over);
  return [start, end];
}
