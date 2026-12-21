// Which agent's log modal is open ("Open log" on a board card, a toast, a desktop notification). A tiny module store so any of them
// can open the one modal that AgentsNotifier mounts for the whole app.
import { useSyncExternalStore } from "react";

export type LogTarget = { id: string; name: string; href: string };
let target: LogTarget | null = null;
const subs = new Set<() => void>();
const set = (t: LogTarget | null) => { target = t; subs.forEach((f) => f()); };

export const openAgentLog = (t: LogTarget) => set(t);
export const closeAgentLog = () => set(null);
export const useAgentLog = () => useSyncExternalStore((cb) => (subs.add(cb), () => void subs.delete(cb)), () => target, () => null);
