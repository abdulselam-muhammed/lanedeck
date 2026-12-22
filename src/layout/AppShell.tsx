"use client";
// The app shell (VS Code-like): activity bar (48px) + collapsible side panel (220px) on the start side, a slim
// top bar, the page at full width, and a 24px status bar at the bottom. On phones the panel is a drawer.
// CircuitBackdrop draws the page background (the traces) behind all of it.
import React from "react";
import { useSidebar } from "@/context/SidebarContext";
import AppHeader from "./AppHeader";
import AppSidebar from "./AppSidebar";
import Backdrop from "./Backdrop";
import CircuitBackdrop from "./CircuitBackdrop";
import StatusBar from "./StatusBar";
import Toasts from "@/components/inbox/Toasts";
import LoadBanner from "@/components/load/LoadBanner";
import NotifyHelpModal from "@/components/inbox/NotifyHelpModal";
import NotifyNotifier from "@/components/notify/NotifyNotifier";
import AgentsNotifier from "@/components/agents/AgentsNotifier";
import ContextAlerts from "@/components/agents/ContextAlerts";
import NewSessionDialog from "@/components/agents/NewSessionDialog";

export default function AppShell({ children }: { children: React.ReactNode }) {
  const { isExpanded } = useSidebar();
  const margin = isExpanded ? "lg:ms-[268px]" : "lg:ms-12";
  return (
    <div className="min-h-screen pb-6">
      <CircuitBackdrop />
      <AppSidebar />
      <Backdrop />
      <div className={`content-backdrop ms-12 min-h-[calc(100vh-1.5rem)] min-w-0 transition-[margin] duration-200 ease-in-out ${margin}`}>
        <AppHeader />
        {/* a main session close to auto-compaction: a banner under the top bar on every page (server/context-logic.mjs) */}
        <ContextAlerts />
        {/* the "New session" dialog, opened from a session card, a table row, the banner or a toast (src/lib/newSession.ts) */}
        <NewSessionDialog />
        <main className="w-full min-w-0 p-2 md:p-2.5">{children}</main>
      </div>
      <StatusBar />
      <Toasts />
      <NotifyHelpModal />
      <NotifyNotifier />
      <AgentsNotifier />
      <LoadBanner />
    </div>
  );
}
