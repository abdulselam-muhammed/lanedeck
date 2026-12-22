// Sessions removed from lanedeck ("Remove from lanedeck" on a session card): the client side of /api/agents/removed
// (server/removedsessions.mjs). Local-only, CSRF on writes; Claude Code's transcripts are never touched.
import { api } from "@/lib/settings";

export type RemovedSession = { id: string; name: string; at: number };

/** The removed sessions, newest first. */
export async function listRemoved(): Promise<RemovedSession[]> {
  const r = await fetch("/api/agents/removed", { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return ((await r.json()) as { removed: RemovedSession[] }).removed;
}

/** Remove a session (with its name, for the Settings list) or restore one. -> the list now. */
export async function changeRemoved(action: "remove" | "restore", id: string, name = ""): Promise<RemovedSession[]> {
  const { csrf } = await api.csrf();
  const r = await fetch("/api/agents/removed", { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ action, id, name }) });
  if (!r.ok) throw new Error(String(r.status));
  return ((await r.json()) as { removed: RemovedSession[] }).removed;
}
