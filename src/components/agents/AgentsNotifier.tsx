"use client";
// Agents that finish or need you, wherever you are in the app: an in-app toast and, only when you turned it on (the toggle on
// the Agents board, a click that asks the browser's permission), a desktop notification. Clicking either opens the agent's live
// log modal (the same one as "Open log" on the board): it always shows something, unlike raising a window that may be the Claude app.
// Never announces what it saw on its first read (old states are not news) and says each agent+state once.
import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useInbox } from "@/components/inbox/InboxContext";
import { useConfig, useMark, useProject, useT } from "@/context/ConfigContext";
import { desktopNotifyOn } from "@/lib/agentFocus";
import { agentHref } from "@/components/pages/AgentDetailPage";
import { openAgentLog } from "@/lib/agentLog";
import AgentLogModal from "@/components/agents/AgentLogModal";
import { span, transitions, workedMs, type BoardState } from "@/lib/board.mjs";
import { getAgents, subscribe, type MachineAgent } from "@/lib/live/machine";

const EVERY_MS = 5000;

export default function AgentsNotifier() {
  const { toast } = useInbox();
  const t = useT();
  const cfg = useConfig();
  const { id: projectId } = useProject();
  const router = useRouter();
  const pathname = usePathname();
  const icon = useMark().icon;
  const ref = useRef({ toast, t, icon, router, projectId, pathname, window: cfg.agents.windowHours });
  ref.current = { toast, t, icon, router, projectId, pathname, window: cfg.agents.windowHours };

  useEffect(() => {
    let stop = false;
    let prev: Map<string, BoardState> | null = null;
    const said = new Set<string>();
    const open = (a: MachineAgent) => openAgentLog({ id: a.id, name: a.name, href: agentHref(a) });
    const announce = (a: MachineAgent, s: BoardState) => {
      const k = `${a.id}:${s}`;
      if (said.has(k)) return;
      said.add(k);
      const { toast, t, icon, projectId, pathname } = ref.current;
      // The project's own inbox already toasts its agents finishing; this covers every other project and the machine pages.
      if (s === "done" && a.project === projectId && pathname.startsWith("/p/")) return;
      const title = t(s === "done" ? "board.toast.done" : "board.toast.needs", { name: a.name });
      const body = s === "done" ? t("board.toast.doneBody", { time: span(workedMs(a, "done")) }) : t(a.asking ? "board.toast.needsQuestion" : "board.toast.needsPermission");
      toast(title, body, s === "done" ? "done" : "question", undefined, () => open(a));
      if (desktopNotifyOn()) {
        try {
          const n = new Notification(title, { body, tag: `agent:${k}`, icon });
          n.onclick = () => { window.focus(); open(a); n.close(); };
        } catch { /* not allowed here */ }
      }
    };
    // The list is pushed (src/lib/live/machine.ts): judge it whenever it changes, and every few seconds on the local clock
    // (a pending permission turns into "needs you" by time alone). No request here.
    const judge = () => {
      const data = getAgents();
      if (stop || !data) return;
      const hide = new Set(data.hidden);
      const { next, fire } = transitions(prev, data.agents.filter((a) => !hide.has(a.id)));
      prev = next;
      for (const f of fire) announce(f.agent, f.state);
    };
    let seen: unknown = null;
    const off = subscribe(() => { const d = getAgents(); if (d !== seen) { seen = d; judge(); } });
    judge();
    const timer = setInterval(judge, EVERY_MS);
    return () => { stop = true; clearInterval(timer); off(); };
  }, []);
  return <AgentLogModal />;
}
