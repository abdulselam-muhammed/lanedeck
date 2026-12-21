"use client";
// The table view: one row per card with its type, state, people, labels and its value in every custom field.
import React from "react";
import { LabelChip } from "@/components/issues/IssuesParts";
import { useT } from "@/context/ConfigContext";
import type { Field, Item } from "@/lib/projects/api";
import { Avatars, ItemIcon, refOf } from "./ProjectsParts";

const SHOWN = new Set(["SINGLE_SELECT", "TEXT", "NUMBER", "DATE", "ITERATION"]);

export default function Table({ items, fields }: { items: Item[]; fields: Field[] }) {
  const t = useT();
  // "Title" is a text field of every project and already the first column.
  const extra = fields.filter((f) => SHOWN.has(f.type) && f.name !== "Title" && items.some((i) => i.values[f.id]));
  if (!items.length) return <p className="px-3 py-8 text-center text-theme-sm text-muted">{t("gp.table.empty")}</p>;
  const th = "whitespace-nowrap px-3 py-2 text-start text-theme-xs font-medium text-gray-500 dark:text-gray-400";
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-theme-sm">
        <thead>
          <tr className="border-b border-line">
            <th className={th}>{t("gp.table.title")}</th>
            <th className={th}>{t("gp.table.state")}</th>
            <th className={th}>{t("gp.table.assignees")}</th>
            <th className={th}>{t("gp.table.labels")}</th>
            {extra.map((f) => <th key={f.id} className={th}>{f.name}</th>)}
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className="border-t border-line first:border-t-0">
              <td className="max-w-80 px-3 py-2">
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5"><ItemIcon item={i} /></span>
                  <div className="grid min-w-0">
                    {i.url ? <a href={i.url} target="_blank" rel="noopener noreferrer" dir="auto" className="break-words font-medium text-gray-900 hover:text-brand-600 dark:text-white dark:hover:text-brand-400">{i.title}</a> : <span dir="auto" className="break-words font-medium text-gray-900 dark:text-white">{i.title}</span>}
                    <span className="mono text-theme-xs text-muted" dir="ltr">{refOf(i)}</span>
                  </div>
                </div>
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-theme-xs text-gray-600 dark:text-gray-300">{i.state ? t(`gp.state.${i.state}`) : ""}</td>
              <td className="px-3 py-2"><Avatars people={i.assignees} /></td>
              <td className="px-3 py-2"><div className="flex flex-wrap gap-1">{i.labels.map((l) => <LabelChip key={l.name} l={l} />)}</div></td>
              {extra.map((f) => <td key={f.id} dir="auto" className="whitespace-nowrap px-3 py-2 text-theme-xs text-gray-700 dark:text-gray-200">{i.values[f.id]?.text ?? ""}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
