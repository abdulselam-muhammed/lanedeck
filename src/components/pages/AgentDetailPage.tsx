"use client";
// /agents/[id] and /p/[project]/agents/[id]: one agent on its own page. The same detail view the Inbox shows when you pick an
// agent there (AgentSide: progress card, agent card, last actions, subagents), beside the agent's LIVE VIEW (AgentLive: prompt, steps, output, questions, report) and its inbox file when it has one.
// Project-scoped route: the project's live inbox (SSE) gives the tree, so the file and the progress match the Inbox exactly.
// Machine route: the agent comes from the machine-wide list pushed on the tab's live channel (any project, last 48 h), and its
// heavy detail (recent tool calls, the plan's items) from GET /api/agents/:id, read again only when the agent changed; a
// configured project's agent moves to its project-scoped page, an "other" agent stays here without a file.
import React, { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { buildTree, TreeNode, type Agent } from "@/lib/inbox/model";
import { useInbox } from "@/components/inbox/InboxContext";
import { Empty, PageHeader } from "@/components/inbox/bits";
import AgentSide from "@/components/inbox/LivePanel";
import { DocText } from "@/components/inbox/NodeView";
import { useMachineAgents } from "@/lib/live/useMachine";
import { useConfig, useProject, useT } from "@/context/ConfigContext";
import AgentLive from "@/components/agents/AgentLive";

/** Where an agent's page lives: its project's route when the project is configured, else the machine route. */
export const agentHref = (a: { id: string; project?: string }) =>
  a.project && a.project !== "other" ? `/p/${a.project}/agents/${encodeURIComponent(a.id)}` : `/agents/${encodeURIComponent(a.id)}`;

/** One agent with every field (GET /api/agents/:id), read when `sig` changes (the pushed list says the agent moved). */
function useFullAgent(id: string | null, sig: string | null) {
  const [a, setA] = useState<Agent | null>(null);
  useEffect(() => { setA(null); }, [id]);
  useEffect(() => {
    if (!id || !sig) return;
    let stop = false;
    fetch(`/api/agents/${encodeURIComponent(id)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { agent?: Agent } | null) => { if (!stop && j?.agent) setA(j.agent); })
      .catch(() => { /* the lean fields still show */ });
    return () => { stop = true; };
  }, [id, sig]);
  return a;
}

export default function AgentDetailPage({ id, scoped = false }: { id: string; scoped?: boolean }) {
  const t = useT();
  const cfg = useConfig();
  const { base } = useProject();
  const router = useRouter();
  const { tree, updatedAt } = useInbox();
  // the scoped page has the agent from its project's channel: the lean list is enough there (its project); here the board fields
  const { data, error } = useMachineAgents(!scoped);
  const mine = data?.agents.find((a) => a.id === id);
  const full = useFullAgent(scoped ? null : id, mine ? `${mine.lastAt}|${mine.state}|${mine.asking}|${mine.permissionTool}` : null);

  // The machine route hands a configured project's agent over to its own page.
  useEffect(() => {
    if (!scoped && mine && mine.project !== "other") router.replace(agentHref(mine));
  }, [scoped, mine, router]);

  const live = useMemo(() => (scoped ? [...tree.nodes.values()].filter((n) => n.agent?.id === id).sort((a, b) => Number(!!b.file) - Number(!!a.file))[0] : undefined), [scoped, tree, id]);
  const local = useMemo<TreeNode | undefined>(() => {
    if (!mine) return undefined;
    const group = (data?.agents ?? []).filter((a) => a.dir === mine.dir).map((a) => (a.id !== id ? a : full ?? { ...a, progress: undefined, recent: [] })) as unknown as Agent[]; // its detail card waits for the full read
    return buildTree([], group).nodes.get("agent:" + id);
  }, [data, mine, id, full]);
  const n = live ?? local;

  const subHref = (k: TreeNode) => (k.agent ? (scoped ? `${base}/agents/${encodeURIComponent(k.agent.id)}` : `/agents/${encodeURIComponent(k.agent.id)}`) : null);

  const crumbs = [{ label: t("pages.agents.crumb") }, { label: t("pages.agents.title"), href: "/agents" }];
  const ready = scoped ? !!updatedAt || !!data : !!data;
  if (!n) {
    return (
      <>
        <PageHeader crumbs={crumbs} title={id} />
        <Empty icon={ready ? "bot" : "loader"}>{ready ? t("pages.agentPage.gone") : error ? t("pages.agents.unreachable") : t("pages.agents.reading")}</Empty>
      </>
    );
  }
  const f = n.file;
  const proj = n.agent ? cfg.projects.find((p) => p.id === (mine?.project))?.name : undefined;
  return (
    <>
      <PageHeader crumbs={[...crumbs, { label: n.agent?.name ?? id }]} title={<span dir="auto">{n.agent?.name ?? id}</span>} desc={<span dir="ltr" className="mono">{id}</span>} />
      <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid min-w-0 content-start gap-3">
          {n.agent && <AgentLive id={id} agent={n.agent} project={proj ?? mine?.project} />}
          {f && (
            <details className="panel-smoke min-w-0 rounded-xl border border-line/70 bg-card px-3 py-3 shadow-theme-xs md:px-7">
              <summary className="cursor-pointer text-theme-xs text-gray-500 dark:text-gray-400">
                {t("pages.agentPage.file")} <span dir="ltr" className="mono">{f.name}</span>
              </summary>
              <div className="mt-2"><DocText f={f} /></div>
            </details>
          )}
        </div>
        <aside aria-label={t("inbox.live.agent")} className="panel-smoke min-w-0 self-start rounded-xl border border-line/70 bg-card px-3 py-3 shadow-theme-xs">
          <AgentSide n={n} subHref={subHref} />
        </aside>
      </div>
    </>
  );
}
