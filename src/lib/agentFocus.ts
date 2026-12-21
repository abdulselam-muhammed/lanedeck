// Client side of "Show terminal" (POST /api/agents/:id/focus) and of the board's desktop-notification choice.
// A miss is kept per agent (module store) so the board can show the friendly message and the `claude --resume` command
// whether the click came from a card, a toast or a desktop notification.
import { useSyncExternalStore } from "react";
import { api } from "@/lib/settings";
import { lsRead, lsWrite } from "@/lib/storage";

export type Miss = { reason: string; sessionId?: string; cwd?: string | null; live?: boolean; app?: string | null };
type Reply = { ok: boolean; reason?: string; sessionId?: string; cwd?: string | null; live?: boolean; app?: string | null };

let misses = new Map<string, Miss>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const setMiss = (id: string, m: Miss | null) => {
  misses = new Map(misses);
  if (m) misses.set(id, m); else misses.delete(id);
  emit();
};
export const clearMiss = (id: string) => setMiss(id, null);
export const useMisses = () => useSyncExternalStore((cb) => (subs.add(cb), () => void subs.delete(cb)), () => misses, () => misses);

/** Ask the server to bring the agent's window forward; a miss is stored for the board. Resolves true when the window came forward. */
export async function showTerminal(id: string): Promise<boolean> {
  try {
    const { csrf } = await api.csrf();
    const r = await fetch(`/api/agents/${encodeURIComponent(id)}/focus`, { method: "POST", cache: "no-store", headers: { "x-csrf-token": csrf } });
    const j = (await r.json().catch(() => ({}))) as Reply;
    if (j.ok) { clearMiss(id); return true; }
    setMiss(id, { reason: j.reason || "failed", sessionId: j.sessionId, cwd: j.cwd, live: !!j.live, app: j.app ?? null });
  } catch {
    setMiss(id, { reason: "error" });
  }
  return false;
}

const KEY = "laneDeck.agentNotify";
export const notifySupported = () => typeof window !== "undefined" && "Notification" in window;
/** The user's choice (kept in this browser) AND the browser's permission: both must say yes. */
export const desktopNotifyOn = () => lsRead(KEY) === "1" && notifySupported() && Notification.permission === "granted";
export const desktopNotifyChoice = () => lsRead(KEY) === "1";

/** Turn desktop notifications on or off. The permission is only ever asked here, from a click. Resolves the state now in force. */
export async function setDesktopNotify(on: boolean): Promise<"on" | "off" | "blocked" | "unsupported"> {
  if (!notifySupported()) return "unsupported";
  if (!on) { lsWrite(KEY, "0"); return "off"; }
  let perm = Notification.permission;
  if (perm === "default") perm = await Notification.requestPermission();
  if (perm !== "granted") { lsWrite(KEY, "0"); return "blocked"; }
  lsWrite(KEY, "1");
  return "on";
}
