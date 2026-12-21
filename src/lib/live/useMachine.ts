"use client";
// React side of the tab's machine-wide live store (./machine.ts): the hooks the pages, the sidebar, the status bar and the
// notifier read. A hook that needs more than every page gets holds its topic while it is mounted (the store tells the server).
import { useEffect, useSyncExternalStore } from "react";
import { getAgents, getLoad, getMachine, hasFailed, holdTopic, isConnected, subscribe, type AgentsData, type MachineInfo } from "./machine";
import type { LoadData } from "@/components/load/LoadContext";

const none = () => null;

/** Every agent on this PC. `board`: the fields the board, the table and the overview show (else only the notifier's). */
export function useMachineAgents(board = false): { data: AgentsData | null; error: boolean } {
  useEffect(() => (board ? holdTopic("agents") : undefined), [board]);
  const data = useSyncExternalStore(subscribe, getAgents, none);
  const error = useSyncExternalStore(subscribe, hasFailed, () => false);
  return { data: data && (!board || data.level === "board") ? data : null, error };
}

/** How many agents run right now (the sidebar and the status bar badges); null before the first list. */
export function useRunningCount(): number | null {
  return useSyncExternalStore(subscribe, () => {
    const d = getAgents();
    return d ? d.agents.reduce((n, a) => n + (a.state === "run" ? 1 : 0), 0) : null;
  }, none);
}

/** The machine load. `full`: the Load page's history, processes and docker (else the numbers every page shows). */
export function useMachineLoad(full = false): { data: LoadData | null; error: boolean } {
  useEffect(() => (full ? holdTopic("load") : undefined), [full]);
  const data = useSyncExternalStore(subscribe, getLoad, none);
  const error = useSyncExternalStore(subscribe, hasFailed, () => false);
  return { data, error };
}

/** The per-project counters and the GitHub budget (the machine overview, Settings). */
export function useMachineInfo(): MachineInfo | null {
  useEffect(() => holdTopic("machine"), []);
  return useSyncExternalStore(subscribe, getMachine, none);
}

/** Is the tab's live channel up (an agent's log falls back to polling while it is not). */
export const useLiveUp = () => useSyncExternalStore(subscribe, isConnected, () => false);
