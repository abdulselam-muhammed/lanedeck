"use client";
// The state of a project's Telegram bot for the sidebar dot: read once per project switch from GET /api/telegram, and again when
// the Telegram page broadcasts a change (window event "laneDeck:telegram"). No polling.
import { useEffect, useState } from "react";

export type TgState = "paired" | "unpaired" | "invalid" | "none";
export const TELEGRAM_EVENT = "laneDeck:telegram";
type Raw = { tokenSet?: boolean; connected?: boolean; paired?: boolean; invalid?: boolean };

/** Maps the server status to the dot: invalid token wins, then paired, then connected-but-unpaired; no token shows nothing. */
export function tgState(s: Raw | null | undefined): TgState {
  if (!s || !s.tokenSet) return "none";
  if (s.invalid) return "invalid";
  if (s.connected && s.paired) return "paired";
  if (s.connected) return "unpaired";
  return "none";
}

/** Tell the sidebar that this project's Telegram status changed (called by the Telegram page after every status update). */
export function announceTelegram(project: string, status: Raw | null) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(TELEGRAM_EVENT, { detail: { project, state: tgState(status) } }));
}

export function useTelegramState(project: string): TgState {
  const [state, setState] = useState<TgState>("none");
  useEffect(() => {
    let live = true;
    setState("none");
    fetch("/api/telegram", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (live && j?.projects) setState(tgState(j.projects[project])); })
      .catch(() => {});
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { project: string; state: TgState } | undefined;
      if (d && d.project === project) setState(d.state);
    };
    window.addEventListener(TELEGRAM_EVENT, on);
    return () => { live = false; window.removeEventListener(TELEGRAM_EVENT, on); };
  }, [project]);
  return state;
}
