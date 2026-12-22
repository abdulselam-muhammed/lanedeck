"use client";
// Session-context alerts on every page (the rules: server/context-logic.mjs nextAlert / bannerShows; the numbers: server/context.mjs).
//   * info, recommend, warn: an in-app toast and, when the Agents board's desktop notifications are on, a desktop notification,
//     suggesting a handoff with /lanedeck:handoff and a new session. Only while the session is idle; once per level per session.
//   * critical ("compaction is close"): the same once, plus a banner across the top of every page that stays until it is hidden
//     for that session, and comes back when the session grew by another 5% of its limit.
//   * a big session whose cache likely expired: a quieter toast (no desktop notification), once per idle stretch.
// A toast's click and the banner's button open the "New session" dialog of that session (src/lib/newSession.ts).
// What was said and what was hidden is kept in this browser (localStorage), so a reload or another tab does not say it again.
// The project's Telegram chat is told by the server (server/context.mjs createContextAlerts).
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useInbox } from "@/components/inbox/InboxContext";
import { Icon } from "@/components/inbox/IconSprite";
import { useConfig, useMark, useT } from "@/context/ConfigContext";
import { desktopNotifyOn } from "@/lib/agentFocus";
import { getAgents, subscribe, type MachineAgent } from "@/lib/live/machine";
import { lsRead, lsWrite } from "@/lib/storage";
import { openNewSession } from "@/lib/newSession";
import { NewSessionButton } from "@/components/agents/NewSessionDialog";
import { bannerShows, nextAlert, shortTokens, type Said } from "../../../server/context-logic.mjs";

const SAID_KEY = "laneDeck.ctxSaid";
const HIDDEN_KEY = "laneDeck.ctxBannerHidden";
const KEEP_MS = 14 * 864e5;
type SaidMap = Record<string, Said & { at: number }>;
type HiddenMap = Record<string, { pct: number; at: number }>;
const readMap = <T,>(k: string): Record<string, T> => { try { const j = JSON.parse(lsRead(k) ?? "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; } };
const writeMap = <T extends { at: number }>(k: string, m: Record<string, T>) => {
  const now = Date.now();
  for (const [id, v] of Object.entries(m)) if (!v || now - v.at > KEEP_MS) delete m[id];
  lsWrite(k, JSON.stringify(m));
};
const none = () => null;
/** A click on a context toast opens the "New session" dialog of its session (a session of no configured project: nothing). */
const newSessionOf = (s: MachineAgent) => (s.project && s.project !== "other" ? () => openNewSession({ pid: s.project, sid: s.id, name: s.name }) : undefined);

export default function ContextAlerts() {
  const t = useT();
  const cfg = useConfig();
  const { toast } = useInbox();
  const icon = useMark().icon;
  const data = useSyncExternalStore(subscribe, getAgents, none);
  // what was said / hidden, read after mount (localStorage is browser-only: never during the server render)
  const [said, setSaid] = useState<SaidMap>({});
  const [hidden, setHidden] = useState<HiddenMap>({});
  const ready = useRef(false);
  useEffect(() => {
    setSaid(readMap(SAID_KEY)); setHidden(readMap(HIDDEN_KEY)); ready.current = true;
    const onStorage = (e: StorageEvent) => { if (e.key === SAID_KEY) setSaid(readMap(SAID_KEY)); if (e.key === HIDDEN_KEY) setHidden(readMap(HIDDEN_KEY)); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const ref = useRef({ toast, t, icon });
  ref.current = { toast, t, icon };

  const on = cfg.context?.enabled !== false;
  const sessions = (data?.sessions ?? []).filter((s) => !(data?.hidden ?? []).includes(s.id));

  // Judge the sessions whenever the pushed list changes.
  useEffect(() => {
    if (!on || !ready.current || !sessions.length) return;
    const map = readMap<Said & { at: number }>(SAID_KEY); // the freshest copy: another tab may have said it a moment ago
    let changed = false;
    for (const s of sessions) {
      const a = nextAlert(s, map[s.id]);
      if (!a) continue;
      const c = s.context!;
      const { toast, t, icon } = ref.current;
      const size = shortTokens(c.tokens), limit = c.limit ? shortTokens(c.limit) : "";
      if ("cold" in a) {
        map[s.id] = { ...map[s.id], cold: c.lastAt, at: Date.now() };
        toast(t("ctx.toast.coldTitle", { name: s.name }), t("ctx.toast.coldBody"), "", undefined, newSessionOf(s));
      } else {
        map[s.id] = { ...map[s.id], level: a.level, at: Date.now() };
        const crit = a.level === "critical";
        const title = crit ? t("ctx.toast.criticalTitle", { name: s.name }) : t("ctx.toast.title", { name: s.name, size });
        const body = crit ? t("ctx.toast.criticalBody", { size, limit }) : t("ctx.toast.body");
        toast(title, body, "question", undefined, newSessionOf(s));
        if (desktopNotifyOn()) {
          try { new Notification(title, { body, tag: `ctx:${s.id}:${a.level}`, icon }); } catch { /* not allowed here */ }
        }
      }
      changed = true;
    }
    if (changed) { writeMap(SAID_KEY, map); setSaid({ ...map }); }
  }, [data, on]); // eslint-disable-line react-hooks/exhaustive-deps -- `sessions` is derived from `data`

  if (!on) return null;
  const shown = sessions.filter((s) => bannerShows(s, said[s.id], hidden[s.id]?.pct ?? null));
  if (!shown.length) return null;
  const s = shown[0];
  const c = s.context!;
  const hide = (x: MachineAgent) => {
    const m = readMap<{ pct: number; at: number }>(HIDDEN_KEY);
    m[x.id] = { pct: x.context?.pct ?? 0, at: Date.now() };
    writeMap(HIDDEN_KEY, m);
    setHidden({ ...m });
  };
  return (
    <div role="alert" className="sticky top-10 z-[55] border-b border-error-500/30 bg-shell text-theme-sm text-error-800 dark:text-error-200">
      {/* the tint sits on an opaque layer: the page never shows through while it scrolls under the banner */}
      <div className="flex min-w-0 flex-wrap items-start gap-2 bg-error-50 px-3 py-2 dark:bg-error-500/15">
        <Icon name="alert" className="s14 mt-0.5 shrink-0" />
        {/* the text keeps at least ~14rem: on a phone the buttons wrap under it instead of squeezing it */}
        <div className="min-w-0 flex-1 basis-56">
          <p className="break-words font-semibold" dir="auto">{t("ctx.banner.title", { name: s.name })}{shown.length > 1 ? ` (${t("ctx.banner.more", { n: shown.length - 1 })})` : ""}</p>
          <p className="break-words text-theme-xs" dir="auto">{t("ctx.banner.body", { size: shortTokens(c.tokens), limit: c.limit ? shortTokens(c.limit) : "", pct: c.pct != null ? Math.round(c.pct * 100) : "" })}</p>
        </div>
        <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
          <NewSessionButton pid={s.project} sid={s.id} name={s.name} className="inline-flex items-center gap-1 rounded-md border border-error-500/30 px-2 py-1 text-theme-xs font-semibold hover:bg-error-500/10" />
          <button type="button" onClick={() => hide(s)} className="rounded-md px-2 py-1 text-theme-xs font-medium hover:bg-error-500/10">{t("ctx.banner.dismiss")}</button>
        </div>
      </div>
    </div>
  );
}
