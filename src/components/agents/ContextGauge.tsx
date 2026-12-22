"use client";
// The context gauge of a main Claude Code session (the Agents board's session cards and the table): the size of its context
// ("412K"), the compaction limit observed for its model when one is known ("of 967K") and the level colour. A hover or focus
// opens a tooltip in plain words: what the number means, the levels, and the cold-cache note. The numbers come from the
// server (server/context.mjs); nothing shows when it has none.
import React from "react";
import { useConfig, useT } from "@/context/ConfigContext";
import { shortTokens, type SessionContext } from "../../../server/context-logic.mjs";

export function ContextGauge({ c }: { c: SessionContext | null | undefined }) {
  const t = useT();
  const cfg = useConfig();
  const tipId = React.useId();
  // The tooltip is placed against the window (position: fixed), so a table's scroll box or a card never clips it.
  const [pos, setPos] = React.useState<{ top: number; left: number; up: boolean } | null>(null);
  const show = (e: React.SyntheticEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const w = Math.min(320, window.innerWidth * 0.8);
    const up = r.bottom + 220 > window.innerHeight && r.top > 220;
    const start = document.documentElement.dir === "rtl" ? r.right - w : r.left;
    setPos({ top: up ? r.top - 6 : r.bottom + 6, left: Math.max(8, Math.min(start, window.innerWidth - w - 8)), up });
  };
  const hide = () => setPos(null);
  React.useEffect(() => {
    if (!pos) return;
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [pos]);
  if (!c) return null;
  const lv = cfg.context?.levels ?? { info: 200000, recommend: 350000, warn: 500000 };
  const size = shortTokens(c.tokens);
  const pct = c.pct != null ? Math.round(c.pct * 100) : null;
  return (
    <span className="relative inline-flex min-w-0" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      <span tabIndex={0} aria-describedby={tipId} aria-label={`${t("ctx.label")}: ${size}${c.limit ? ` ${t("ctx.of", { limit: shortTokens(c.limit) })}` : ""}. ${t(`ctx.level.${c.level}`)}`}
        className={`ctx-gauge is-${c.level} rounded-md px-1 outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30`}>
        <span className="ctx-dot" aria-hidden="true" />
        <span dir="ltr" className="tnum mono font-medium text-gray-800 dark:text-white/90">{size}</span>
        {c.limit != null && <span dir="auto" className="tnum text-gray-500 dark:text-gray-400">{t("ctx.of", { limit: shortTokens(c.limit) })}</span>}
        {pct != null && <span className="ctx-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, pct)}%` }} /></span>}
        {c.coldCache && <span className="text-gray-500 dark:text-gray-400">· {t("ctx.cold")}</span>}
      </span>
      <span id={tipId} role="tooltip" hidden={!pos} style={pos ? { top: pos.top, left: pos.left, transform: pos.up ? "translateY(-100%)" : undefined } : undefined}
        className="ctx-tip grid gap-1.5 rounded-lg border border-line bg-pop p-2.5 text-start text-theme-xs font-normal leading-5 text-gray-700 shadow-theme-lg dark:text-gray-300">
        <b className="font-semibold text-gray-900 dark:text-white">{t(`ctx.level.${c.level}`)}</b>
        <span>{t("ctx.tip.what", { size })}</span>
        <span>{c.limit != null && pct != null ? t("ctx.tip.limit", { limit: shortTokens(c.limit), pct }) : t("ctx.tip.noLimit")}</span>
        <span>{t("ctx.tip.levels", { info: shortTokens(lv.info), recommend: shortTokens(lv.recommend), warn: shortTokens(lv.warn), pct: cfg.context?.criticalPct ?? 85 })}</span>
        {c.coldCache && <span className="font-medium text-gray-900 dark:text-white">{t("ctx.tip.cold")}</span>}
      </span>
    </span>
  );
}
