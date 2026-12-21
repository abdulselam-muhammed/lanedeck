"use client";
// A light read of one project's PR board for the overview cards: how many PRs wait for you and for the reviewer.
// Reads the board's summary (/api/p/<id>/prs/board?summary=1: each PR's waiting side, not the whole board) every 60 s while the tab is
// visible, revalidated with its ETag (304 when nothing moved); the board page itself uses the WebSocket.
import { useEffect, useState } from "react";
import type { Who } from "@/lib/prs/model";

/** GET /api/prs/board?summary=1 (server/prs/board.mjs boardSummary). */
export type BoardSummary = { loading: boolean; error?: string | null; prs: { number: number; url: string; headRef: string; who: Who; ci: { pass: number; fail: number; run: number; queue: number } }[] };

export type PrSummary = { open: number; us: number; reviewer: number };

export function useProjectPrs(projectId: string): PrSummary | null {
  const [sum, setSum] = useState<PrSummary | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setSum(null);
    const tick = async () => {
      if (!document.hidden) {
        try {
          const b = (await (await fetch(`/api/p/${projectId}/prs/board?summary=1`, { cache: "no-cache" })).json()) as BoardSummary;
          if (!stop && Array.isArray(b.prs) && !b.loading)
            setSum({ open: b.prs.length, us: b.prs.filter((p) => p.who === "us").length, reviewer: b.prs.filter((p) => p.who === "reviewer").length });
        } catch {
          /* the board is not up yet */
        }
      }
      if (!stop) timer = setTimeout(tick, 60000);
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [projectId]);
  return sum;
}
