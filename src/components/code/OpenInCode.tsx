"use client";
// "Open in LD Code": a link to the file's working-tree version in the project's editor page (/p/:p/code?path=), from the files
// map's reader and the Git page's file rows. Icon only when `compact` (the label is then its title and accessible name).
import Link from "next/link";
import { Icon } from "@/components/inbox/IconSprite";
import { useProject, useT } from "@/context/ConfigContext";

export function codeHref(base: string, path: string, line?: number) {
  return `${base}/code?${new URLSearchParams({ path, ...(line ? { line: String(line) } : {}) })}`;
}

export default function OpenInCode({ path, compact = false, className = "" }: { path: string; compact?: boolean; className?: string }) {
  const t = useT();
  const { base } = useProject();
  const label = t("code.openInCode");
  return (
    <Link href={codeHref(base, path)} title={label} aria-label={compact ? `${label}: ${path}` : undefined} className={`inline-flex shrink-0 items-center gap-1.5 ${className}`}>
      <Icon name="code" className="s14" />
      {!compact && <span>{label}</span>}
    </Link>
  );
}
