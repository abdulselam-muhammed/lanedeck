"use client";
// The board view: one column per option of the grouping field, cards with their type, "repo #n", title, people, labels and linked
// PR. A card moves by dragging its grip (pointer events: mouse, pen and touch; the board scrolls sideways when the pointer nears an
// edge, Escape cancels), or by the "Move to…" menu, a native select that works with a keyboard and on a phone. The page confirms
// and writes; this file only reports "move this card to that option".
import React, { useRef, useState } from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { LabelChip } from "@/components/issues/IssuesParts";
import { useT } from "@/context/ConfigContext";
import type { Field, Item } from "@/lib/projects/api";
import { NONE, type Column } from "@/lib/projects/board.mjs";
import { Avatars, ColorDot, ItemIcon, refOf } from "./ProjectsParts";

type Drag = { item: Item; x: number; y: number; over: string | null };

function Card({ item, cols, current, onMove, onGrab, dragging }: { item: Item; cols: Column[]; current: string; onMove: (item: Item, optionId: string) => void; onGrab: (e: React.PointerEvent<HTMLButtonElement>, item: Item) => void; dragging: boolean }) {
  const t = useT();
  const title = item.type === "REDACTED" ? t("gp.card.hidden") : item.title;
  const ref = refOf(item);
  const targets = cols.filter((c) => c.id !== NONE && c.id !== current);
  return (
    <li className={`group/card grid gap-1.5 rounded-lg border border-line bg-card p-2.5 shadow-theme-xs ${dragging ? "opacity-40" : ""}`}>
      <div className="flex min-w-0 items-center gap-1.5 text-theme-xs text-muted">
        <ItemIcon item={item} />
        <span className="mono min-w-0 flex-1 truncate" dir="ltr">{ref || t("gp.card.draft")}</span>
        {targets.length > 0 && (
          <span className="focus-within:ring-brand-500 relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line text-gray-500 focus-within:ring-2 hover:border-brand-500 dark:text-gray-300">
            <Icon name="corner" className="s14" />
            <select aria-label={t("gp.card.moveLabel", { title })} value="" onChange={(e) => e.target.value && onMove(item, e.target.value)} className="absolute inset-0 h-full w-full cursor-pointer opacity-0">
              <option value="">{t("gp.card.moveTo")}</option>
              {targets.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </span>
        )}
        {targets.length > 0 && (
          <button type="button" aria-label={t("gp.card.drag", { title })} title={t("gp.card.drag", { title })} onPointerDown={(e) => onGrab(e, item)} className="inline-flex h-7 w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-gray-400 hover:bg-strip active:cursor-grabbing">
            <Icon name="grip" className="s14" />
          </button>
        )}
      </div>
      {item.url ? (
        <a href={item.url} target="_blank" rel="noopener noreferrer" dir="auto" className="min-w-0 break-words text-theme-sm font-semibold text-gray-900 hover:text-brand-600 dark:text-white dark:hover:text-brand-400">{title}</a>
      ) : (
        <span dir="auto" className="min-w-0 break-words text-theme-sm font-semibold text-gray-900 dark:text-white">{title}</span>
      )}
      {(item.labels.length > 0 || item.linked.length > 0) && (
        <div className="flex flex-wrap items-center gap-1">
          {item.labels.slice(0, 4).map((l) => <LabelChip key={l.name} l={l} />)}
          {item.labels.length > 4 && <span className="text-theme-xs text-muted" title={item.labels.slice(4).map((l) => l.name).join(", ")}>+{item.labels.length - 4}</span>}
          {item.linked.slice(0, 2).map((p) => (
            <a key={p.number} href={p.url} target="_blank" rel="noopener noreferrer" title={t("gp.card.linkedPr", { n: p.number })} className="mono inline-flex items-center gap-1 rounded-full border border-line px-1.5 text-theme-xs leading-5 text-gray-700 hover:border-brand-500 dark:text-gray-200" dir="ltr">
              <Icon name="git-pull-request" className={`s14 ${p.state === "merged" ? "text-violet-500" : p.state === "open" ? "text-success-500" : "text-muted"}`} />#{p.number}
            </a>
          ))}
        </div>
      )}
      {item.assignees.length > 0 && <Avatars people={item.assignees} />}
    </li>
  );
}

export default function Board({ cols, field, onMove, onAdd, canAdd }: { cols: Column[]; field: Field; onMove: (item: Item, optionId: string) => void; onAdd: (optionId: string) => void; canAdd: boolean }) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const colOf = (item: Item) => item.values[field.id]?.optionId || NONE;

  const overOf = (x: number, y: number) => {
    for (const el of document.elementsFromPoint(x, y)) {
      const c = (el as HTMLElement).dataset?.col;
      if (c) return c;
    }
    return null;
  };

  const grab = (e: React.PointerEvent<HTMLButtonElement>, item: Item) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    const id = e.pointerId;
    try { el.setPointerCapture(id); } catch { /* the pointer is already gone */ }
    const sx = e.clientX, sy = e.clientY;
    let active = false;
    const done = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key);
      setDrag(null);
    };
    const move = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      active = true;
      const box = scroller.current?.getBoundingClientRect();
      if (box && scroller.current) {
        if (ev.clientX < box.left + 48) scroller.current.scrollLeft -= 14;
        else if (ev.clientX > box.right - 48) scroller.current.scrollLeft += 14;
      }
      setDrag({ item, x: ev.clientX, y: ev.clientY, over: overOf(ev.clientX, ev.clientY) });
    };
    const up = (ev: PointerEvent) => {
      const over = active ? overOf(ev.clientX, ev.clientY) : null;
      done();
      if (over && over !== colOf(item)) onMove(item, over);
    };
    const cancel = () => done();
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape") done(); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key);
  };

  return (
    <>
      <div ref={scroller} className="flex max-w-full items-start gap-3 overflow-x-auto pb-3" role="list" aria-label={field.name}>
        {cols.map((c) => {
          const over = drag?.over === c.id && drag.item && colOf(drag.item) !== c.id;
          return (
            <section key={c.id} role="listitem" aria-label={c.id === NONE ? t("gp.col.none", { field: field.name }) : c.name} data-col={c.id === NONE ? undefined : c.id} className={`flex w-[17rem] max-w-[85vw] shrink-0 flex-col gap-2 rounded-xl border bg-strip/60 p-2 transition ${over ? "border-brand-500 ring-2 ring-brand-500/30" : "border-line"}`}>
              <header className="grid gap-0.5 px-1 pt-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <ColorDot color={c.color} />
                  <h3 dir="auto" className="min-w-0 flex-1 truncate text-theme-sm font-semibold text-gray-800 dark:text-white/90">{c.id === NONE ? t("gp.col.none", { field: field.name }) : c.name}</h3>
                  <span className="tnum rounded-full bg-gray-200/70 px-1.5 text-theme-xs leading-5 text-gray-600 dark:bg-white/10 dark:text-gray-300" title={t("gp.col.count", { n: c.items.length })}>{c.items.length}</span>
                </div>
                {c.description && <p dir="auto" className="line-clamp-2 text-theme-xs text-muted">{c.description}</p>}
              </header>
              <ul className="grid gap-2">
                {c.items.map((it) => <Card key={it.id} item={it} cols={cols} current={c.id} onMove={onMove} onGrab={grab} dragging={drag?.item.id === it.id} />)}
              </ul>
              {c.items.length === 0 && <p className="px-1 py-3 text-center text-theme-xs text-muted">{t("gp.col.empty")}</p>}
              {canAdd && (
                <button type="button" onClick={() => onAdd(c.id)} className="inline-flex h-8 items-center justify-start gap-1.5 rounded-lg px-2 text-theme-xs font-medium text-gray-600 hover:bg-strip dark:text-gray-300">
                  <Icon name="plus" className="s14" />{t("gp.col.add")}
                </button>
              )}
            </section>
          );
        })}
      </div>
      {drag && (
        // Pointer coordinates are physical, so this one fixed element positions itself with left/top.
        <div aria-hidden="true" className="pointer-events-none fixed z-[70] flex max-w-64 items-center gap-1.5 rounded-lg border border-brand-500 bg-card px-2.5 py-1.5 text-theme-xs font-semibold text-gray-900 shadow-theme-lg dark:text-white" style={{ left: drag.x + 10, top: drag.y + 10 }}>
          <ItemIcon item={drag.item} className="s14" /><span dir="auto" className="truncate">{drag.item.title}</span>
        </div>
      )}
    </>
  );
}
