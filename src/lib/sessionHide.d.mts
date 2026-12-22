type Hideable = { id: string; session?: string | null; desktopArchived?: boolean | null; desktopDeleted?: boolean | null };
export type SessionMark = { archived: boolean; deleted: boolean; hidden: boolean };
export function boardVisible<A extends Hideable>(sessions: A[], agents: A[], o: { hidden: Set<string>; hideArchived?: boolean; show?: boolean }): { sessions: A[]; agents: A[]; count: number; marks: Map<string, SessionMark> };
export function withoutRemoved<A extends { id: string; session?: string | null; removed?: boolean | null }>(sessions: A[], agents: A[], gone?: Set<string>): { sessions: A[]; agents: A[] };
export function familyIds(sid: string, agents: { id: string; session?: string | null }[]): string[];
