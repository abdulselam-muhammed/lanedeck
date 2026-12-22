import React from "react";
import "./hourglass.css";

/**
 * Waiting: a translucent, glowing hourglass in the accent blue (a slow turn; still when reduced motion is asked). Shared by the Runners page
 * and the Issues page. `bare` draws only the glass (aria-hidden, no text) for places that carry their own status text.
 */
export function Hourglass({ label = "Loading", size = 44, bare = false }: { label?: string; size?: number; bare?: boolean }) {
  const glass = (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id="hg-sand" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6aa4d0" stopOpacity="0.85" />
          <stop offset="1" stopColor="#2dd4bf" stopOpacity="0.35" />
        </linearGradient>
      </defs>
      <g className="ci-hourglass-body">
        <path d="M12 6h24M12 42h24" stroke="#8dbbdd" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M15 6c0 9 9 12 9 18s-9 9-9 18M33 6c0 9-9 12-9 18s9 9 9 18" stroke="#6aa4d0" strokeOpacity="0.9" strokeWidth="1.8" fill="rgba(106,164,208,0.07)" />
        <path className="ci-sand-top" d="M18 13h12c-1.5 4-4 6-6 7.5C22 19 19.5 17 18 13z" fill="url(#hg-sand)" />
        <path className="ci-sand-bottom" d="M17.5 39c1.5-4.5 4.5-6.5 6.5-7.5 2 1 5 3 6.5 7.5z" fill="url(#hg-sand)" />
        <line className="ci-sand-stream" x1="24" y1="22" x2="24" y2="33" stroke="#8dbbdd" strokeWidth="1.2" strokeDasharray="1.5 2.5" />
      </g>
    </svg>
  );
  if (bare) return <span className="ci-hourglass inline-flex" aria-hidden="true">{glass}</span>;
  return (
    <div role="status" aria-label={label} className="ci-hourglass flex flex-col items-center justify-center gap-2 py-3">
      {glass}
      <span className="text-theme-xs tracking-wide text-muted">{label}...</span>
    </div>
  );
}
