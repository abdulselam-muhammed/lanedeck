"use client";
// Small pieces of the Issues page shared by the list, the detail pane and the New issue dialog.
import React from "react";
import { Icon } from "@/components/inbox/IconSprite";
import { FixNote } from "@/components/notify/GhParts";
import { useT } from "@/context/ConfigContext";
import type { ApiError, Issue, Label } from "@/lib/issues/api";

/** A label as a small chip with its GitHub color as a dot (the text keeps the theme's own contrast, light and dark). */
export function LabelChip({ l, onClick, title }: { l: Label; onClick?: () => void; title?: string }) {
  const body = (
    <>
      <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: `#${l.color}` }} />
      <span className="truncate">{l.name}</span>
    </>
  );
  const cls = "inline-flex max-w-40 items-center gap-1 rounded-full border border-line px-1.5 text-theme-xs leading-5 text-gray-700 dark:text-gray-200";
  return onClick ? (
    <button type="button" dir="auto" title={title ?? l.name} onClick={onClick} className={`${cls} hover:border-brand-500`}>{body}</button>
  ) : (
    <span dir="auto" title={title ?? l.name} className={cls}>{body}</span>
  );
}

/** The state icon of an issue: open (green dot), closed as done (brand check), closed as not planned (grey). */
export function StateIcon({ issue, className = "s16" }: { issue: Pick<Issue, "state" | "stateReason">; className?: string }) {
  const t = useT();
  const np = issue.stateReason === "not_planned";
  const [name, tone, label] =
    issue.state === "open" ? ["circle-dot", "text-success-600 dark:text-success-400", "issues.stateOpen"]
    : np ? ["circle", "text-muted", "issues.stateNotPlanned"]
    : ["circle-check", "text-brand-600 dark:text-brand-400", "issues.stateClosed"];
  return (
    <span role="img" aria-label={t(label)} title={t(label)} className={`inline-flex shrink-0 ${tone}`}>
      <Icon name={name} className={className} />
    </span>
  );
}

const TERMINAL: Record<string, string> = { scope: "gh auth refresh -h github.com -s repo", auth: "gh auth login -h github.com" };

/** Why GitHub could not be read or written, in plain words; a problem fixed in a terminal shows the exact command. */
export function ErrorNote({ error }: { error: ApiError | { code: string; text?: string } }) {
  const t = useT();
  if (error.code === "aborted") return null;
  const text = t(`issues.err.${error.code}`);
  const known = text !== `issues.err.${error.code}`;
  if (TERMINAL[error.code]) return <FixNote data-code={error.code} text={text} run={t("issues.err.scope.run")} cmd={TERMINAL[error.code]} hint={null} />;
  const warn = ["budget", "network", "ratelimit", "failed", "unreachable", "too-fast"].includes(error.code);
  return (
    <div role="alert" data-code={error.code} className={`mb-3 flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-theme-sm ${warn ? "border-warning-500/30 bg-warning-500/10 text-warning-800 dark:text-warning-200" : "border-error-500/30 bg-error-500/10 text-error-700 dark:text-error-300"}`}>
      <Icon name="alert" className="s16 mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{known ? text : error.text || t("issues.err.failed")}</span>
    </div>
  );
}
