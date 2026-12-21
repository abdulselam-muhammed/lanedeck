"use client";
// The action menu of a commit or branch row: opened by a right-click or by the row's "..." button (touch). Drawn in a portal on
// <body>, so it follows the page direction (the graph list itself is always left to right) and is never cut by a scrolling pane.
// Arrow keys move, Esc and a click outside close it. An item that cannot run now is disabled with its reason under it; a reason that
// holds for the whole repository (`note`, e.g. a merge in progress) is shown once, on top.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/inbox/IconSprite";

export type MenuItem = { label: string; icon: string; onSelect: () => void; off?: boolean; why?: string | null; danger?: boolean } | "sep";

export function RowMenu({ x, y, label, head, note, items, onClose }: { x: number; y: number; label: string; head: string; note?: string | null; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // keep it on screen
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    setPos({ left: Math.max(8, Math.min(x, vw - r.width - 8)), top: Math.max(8, Math.min(y, vh - r.height - 8)) });
  }, [x, y]);

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", away, true);
      if (back && back.isConnected) back.focus();
    };
  }, [onClose]);

  const move = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const els = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    els[(i + (e.key === "ArrowDown" ? 1 : els.length - 1) + els.length) % els.length]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      onKeyDown={move}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-99999 grid max-h-[70vh] w-[min(280px,calc(100vw-16px))] overflow-y-auto rounded-xl border border-line bg-[var(--pop)] p-1 shadow-theme-lg"
    >
      <p dir="ltr" className="mono truncate px-2.5 pt-1 pb-1.5 text-start text-[11px] text-muted">
        {head}
      </p>
      {note && (
        <p dir="auto" className="mx-1 mb-1 flex items-start gap-1.5 rounded-lg bg-warning-500/10 px-2 py-1.5 text-theme-xs leading-5 text-warning-800 dark:text-warning-300">
          <Icon name="alert" className="s14 mt-0.5 shrink-0" />
          {note}
        </p>
      )}
      {items.map((it, i) =>
        it === "sep" ? (
          <hr key={i} className="my-1 border-line/60" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            disabled={!!it.off || !!it.why}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
            className={`grid grid-cols-[16px_minmax(0,1fr)] items-start gap-x-2 rounded-lg px-2.5 py-1.5 text-start text-theme-sm outline-none hover:bg-strip focus-visible:bg-strip disabled:cursor-not-allowed disabled:hover:bg-transparent ${it.danger ? "text-error-600 dark:text-error-400" : "text-gray-800 dark:text-gray-200"} ${it.off || it.why ? "opacity-60" : ""}`}
          >
            <Icon name={it.icon} className="s16 mt-0.5" />
            <span dir="auto" className="truncate">
              {it.label}
            </span>
            {it.why && (
              <span dir="auto" className="col-start-2 text-theme-xs leading-5 text-muted">
                {it.why}
              </span>
            )}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}
