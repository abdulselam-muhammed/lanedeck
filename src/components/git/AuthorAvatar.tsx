"use client";
// A round author picture: the GitHub photo when known, else the initials on a colour (the lane colour in the graph). A photo that
// fails to load falls back to the initials. `ring`: a ring in that colour around it. `agent`: a small bot badge (a lanedeck agent's branch).
import React, { useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { useT } from "@/context/ConfigContext";
import type { Avatar } from "@/lib/git/model";

/** "Alice Smith" -> "AS", "alice" -> "A", "" -> "?" (bots keep their first letter). */
export function initials(name: string): string {
  const w = name.replace(/\[bot\]/i, "").trim().split(/[\s._-]+/).filter(Boolean);
  if (!w.length) return "?";
  const a = Array.from(w[0])[0] ?? "?";
  const b = w.length > 1 ? (Array.from(w[w.length - 1])[0] ?? "") : "";
  return (a + b).toUpperCase();
}

export function AuthorAvatar({ name, av, size, ring, agent = false, className = "", style, title }: { name: string; av?: Avatar; size: number; ring?: string; agent?: boolean; className?: string; style?: React.CSSProperties; title?: string }) {
  const t = useT();
  const [bad, setBad] = useState<string | null>(null);
  const url = av?.url && av.url !== bad ? av.url : null;
  const bw = ring ? 2 : 0;
  const inner = size - bw * 2;
  const label = av?.bot && !url ? t("git.avatar.bot") : name;
  return (
    <span
      title={title}
      className={`relative inline-grid shrink-0 place-items-center rounded-full ${className}`}
      style={{ width: size, height: size, boxSizing: "border-box", border: ring ? `${bw}px solid ${ring}` : undefined, background: url ? "var(--color-card, #fff)" : (ring ?? "#667085"), ...style }}
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element -- a tiny remote photo: no optimiser, and it must not send a referrer
        <img src={url} alt={t("git.avatar.of", { name })} width={inner} height={inner} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onError={() => setBad(url)} className="rounded-full object-cover" style={{ width: inner, height: inner }} />
      ) : av?.bot ? (
        <span className="inline-grid text-white" style={{ width: Math.round(inner * 0.62), height: Math.round(inner * 0.62) }}>
          <Icon name="bot" className="!h-full !w-full" />
        </span>
      ) : (
        <span aria-label={label} className="leading-none font-semibold text-white select-none" style={{ fontSize: Math.max(8, Math.round(inner * 0.46)) }}>
          {initials(name)}
        </span>
      )}
      {agent && (
        <span title={t("git.avatar.agent")} className="absolute -end-1 -bottom-1 grid place-items-center rounded-full bg-violet-600 text-white ring-1 ring-white dark:ring-gray-900" style={{ width: Math.round(size * 0.46), height: Math.round(size * 0.46) }}>
          <Icon name="bot" className="!h-[80%] !w-[80%]" />
        </span>
      )}
    </span>
  );
}
