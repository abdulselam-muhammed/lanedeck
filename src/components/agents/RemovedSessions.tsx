"use client";
// Settings -> General -> "Removed sessions (N)": the sessions removed from lanedeck (server/removedsessions.mjs), each with
// "Restore". Shown only when there is one. Restoring only takes the session off lanedeck's list; its transcript never moved.
import React, { useEffect, useState } from "react";
import { Card, CardHead } from "@/components/inbox/bits";
import { Icon } from "@/components/inbox/IconSprite";
import { RelTime } from "@/components/common/RelTime";
import { useInbox } from "@/components/inbox/InboxContext";
import { useT } from "@/context/ConfigContext";
import { changeRemoved, listRemoved, type RemovedSession } from "@/lib/removedSessions";

export function RemovedSessions() {
  const t = useT();
  const { toast } = useInbox();
  const [list, setList] = useState<RemovedSession[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    listRemoved().then((l) => { if (live) setList(l); }, () => { if (live) setList([]); });
    return () => { live = false; };
  }, []);
  if (!list?.length) return null;
  const restore = async (s: RemovedSession) => {
    setBusy(s.id);
    try {
      setList(await changeRemoved("restore", s.id));
      toast(t("removed.restored", { name: s.name || s.id.slice(0, 8) }), "", "done");
    } catch { toast(t("removed.failed"), ""); } finally { setBusy(null); }
  };
  return (
    <Card>
      <CardHead title={t("removed.title", { n: list.length })} desc={t("removed.desc")} />
      <ul className="m-0 grid list-none gap-1 px-3 pb-3">
        {list.map((s) => (
          <li key={s.id} className="flex min-w-0 items-center gap-2 rounded-lg border border-line px-3 py-2">
            <span className="grid min-w-0 flex-1">
              <span dir="auto" title={s.name} className="truncate text-theme-sm font-medium text-gray-800 dark:text-white/90">{s.name || s.id.slice(0, 8)}</span>
              <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-gray-500 dark:text-gray-400">
                <span dir="ltr" className="truncate mono">{s.id}</span>
                <span className="shrink-0">· {t("removed.at")} <RelTime at={s.at} /></span>
              </span>
            </span>
            <button type="button" className="btn btn-tonal shrink-0" onClick={() => void restore(s)} disabled={busy === s.id}>
              <Icon name={busy === s.id ? "loader" : "archive-restore"} className={`s14 ${busy === s.id ? "animate-spin" : ""}`} />{t("removed.restore")}
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
