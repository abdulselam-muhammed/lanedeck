// Types of src/lib/files/layout.mjs (the files map's pure layout, level-of-detail and navigation helpers).
type Vec3 = [number, number, number];
type SeedNode = { id: string; kind: "dir" | "file"; parent: string | null; ext: number; spoke: number; x?: number; y?: number; z?: number; slot?: [number, number]; slot3?: [number, number, number, number] };
type Storage = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };

export function hash01(s: string): number;
export function spokeSlot(i: number, n: number, spoke: number, turn?: number): [number, number];
export function sphereDir(i: number, n: number, turn: number): Vec3;
export function spokeSlot3(i: number, n: number, spoke: number, turn?: number): [number, number, number, number];
export function springLength(p: { ext: number }, c: { ext: number }, dims: 2 | 3): number;
export function coneDir(j: number, m: number, axis: Vec3, spread: number, turn: number): Vec3;
export function seedLayout(nodes: SeedNode[], kids: Map<string, string[]>, opts?: { dims?: 2 | 3; prev?: Map<string, number[]>; root?: string }): void;
export function dustAt(f: SeedNode, p: { x?: number; y?: number; z?: number }, dims: 2 | 3): void;
export function tickPlan(o: { dirs: number; stars: number; cached?: boolean; reduced?: boolean }): { warmup: number; cooldown: number };
export function labelBudget(w: number, h: number): number;
export function pickLabels<T extends { pri: number }>(cands: T[], budget: number): T[];
export function labelPri(o: { kind: "dir" | "file"; isRoot: boolean; top: boolean; files?: number; ext?: number; k: number; hover: boolean; found: boolean; searching: boolean; fewFound: boolean; roomy: boolean }): number;
export function pick3DLabels<T extends { forced: boolean; near: boolean; dist: number }>(cands: T[], max?: number): T[];
export function sparksOn(o: { links: number; lit: boolean; reduced?: boolean }): boolean;
export function canSleep(o: { rotating: boolean; settling: boolean; sparks: boolean; busyUntil?: number; lastInput: number; now: number; quiet?: number }): boolean;
export function bloomOn(o: { dark: boolean; nodes: number; fps?: number | null }): boolean;
export type Grid<T> = { cell: number; m: Map<string, T[]> };
export function buildGrid<T extends { id: string; x?: number; y?: number }>(points: T[], cell: number): Grid<T>;
export function gridNearest<T extends { id: string; x?: number; y?: number }>(g: Grid<T>, x: number, y: number, r: number): string | null;
export const POS_PREFIX: string;
export function posKey(pid: string, view: "2d" | "3d", docsOnly?: boolean): string;
export function savePositions(storage: Storage, key: string, pos: Map<string, number[]>, opts?: { max?: number; now?: number }): boolean;
export function loadPositions(storage: Storage, key: string): Map<string, number[]> | null;
export function wheelStep(cam: Vec3, target: Vec3, ray: Vec3, dy: number, o: { near: number; far: number; fly: number }): { cam: Vec3; target: Vec3 };
