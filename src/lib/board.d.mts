export type BoardState = "needs" | "working" | "prompt" | "done";
export const BOARD_STATES: BoardState[];
export const PERMISSION_AFTER_MS: number;
type Judged = { state?: string; asking?: boolean; permissionTool?: string | null; endedTurn?: boolean; handbacks?: number; lastAt?: number };
export function boardState(a: Judged, now?: number): BoardState;
export function span(ms: number): string;
export function workedMs(a: { startedAt: number; bornAt?: number | null; lastAt: number }, state: BoardState, now?: number): number;
export function transitions<T extends Judged & { id: string }>(prev: Map<string, BoardState> | null, agents: T[], now?: number): { next: Map<string, BoardState>; fire: { agent: T; state: BoardState }[] };
