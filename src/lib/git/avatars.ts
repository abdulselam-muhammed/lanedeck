"use client";
// The author pictures of the Git graph: one small store shared by the graph, the commit panel and the branches pane.
// A component asks for the commits it shows ({ sha, email }); the store fetches /api/p/:p/git/avatars once per new address
// (one commit per address is enough, the server reads the address from the repository) and tells every subscriber.
import { useEffect, useSyncExternalStore } from "react";
import { gitGet } from "@/lib/git/api";
import type { Avatar } from "@/lib/git/model";

type Who = { sha: string; email: string };

const known = new Map<string, Avatar>(); // `${pid}|${email}` -> avatar
const pending = new Set<string>();
const subs = new Set<() => void>();
let version = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
const queue = new Map<string, Map<string, string>>(); // pid -> email -> sha

const keyOf = (pid: string, email: string) => `${pid}|${email.trim().toLowerCase()}`;
const emit = () => {
  version++;
  subs.forEach((f) => f());
};

function flush() {
  timer = null;
  for (const [pid, m] of queue) {
    const list = [...m.entries()];
    m.clear();
    for (let i = 0; i < list.length; i += 150) {
      const part = list.slice(i, i + 150);
      gitGet<{ avatars: Record<string, Avatar> }>(pid, `avatars?shas=${part.map(([, sha]) => sha).join(",")}`)
        .then((r) => {
          for (const [email] of part) {
            const k = keyOf(pid, email);
            known.set(k, r.avatars?.[email.trim().toLowerCase()] ?? { url: null, login: null, name: "", bot: false });
            pending.delete(k);
          }
          emit();
        })
        .catch(() => part.forEach(([email]) => pending.delete(keyOf(pid, email)))); // not fatal: initials stay; a later render asks again
    }
  }
  queue.clear();
}

/** The avatar lookup for the commits being shown: `get(email)` is the picture (or undefined while loading / unknown). */
export function useAvatars(pid: string, who: Who[]): (email: string) => Avatar | undefined {
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => version,
    () => 0,
  );
  const sig = who.length + ":" + (who[0]?.sha ?? "") + ":" + (who[who.length - 1]?.sha ?? "");
  useEffect(() => {
    let any = false;
    for (const w of who) {
      if (!w.email || !/^[0-9a-f]{40}$/i.test(w.sha)) continue;
      const k = keyOf(pid, w.email);
      if (known.has(k) || pending.has(k)) continue;
      pending.add(k);
      let m = queue.get(pid);
      if (!m) queue.set(pid, (m = new Map()));
      m.set(w.email, w.sha);
      any = true;
    }
    if (any && !timer) timer = setTimeout(flush, 60);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `sig` stands for the list
  }, [pid, sig]);
  return (email: string) => known.get(keyOf(pid, email));
}
