"use client";
// The claude CLI's sign-in state (#133, server/session/cli-auth.mjs), read from the live channel's sticky `cli.auth` topic.
//   CliAuthChip    the header, always: a green dot and "CLI" when signed in, a grey dot while unknown, a red dot and a short
//                  title when the CLI is missing or signed out; its popover has "Check again", the fix and a link to Settings
//   CliAuthFix     the fix itself (the header popover, the New session dialog)
//   CliAuthStatus  Settings -> Session context: the state in words, with "Check again"
import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useProject, useT } from "@/context/ConfigContext";
import { useInbox } from "@/components/inbox/InboxContext";
import { Icon } from "@/components/inbox/IconSprite";
import { refreshCli, type CliAuth } from "@/lib/newSession";
import { cliChip } from "@/lib/cliChip.mjs";

/** Is the CLI unusable for New session (no CLI, or signed out)? "unknown" (an older CLI) and "checking" never block. */
export const cliBlocked = (a: CliAuth | null | undefined) => a?.state === "missing" || a?.state === "logged_out";

/** The fix, in two short steps. */
export function CliAuthFix({ auth }: { auth: CliAuth }) {
  const t = useT();
  return (
    <div className="grid gap-1.5 text-theme-xs text-gray-700 dark:text-gray-300">
      <span dir="auto">{t(auth.state === "missing" ? "layout.cli.fixMissing" : "layout.cli.fixLogin")}</span>
      <ol className="m-0 grid list-decimal gap-1 ps-5">
        <li dir="auto">{t("layout.cli.step1")} <code dir="ltr" className="mono rounded bg-strip px-1 py-px">claude</code></li>
        <li dir="auto">{t("layout.cli.step2")} <code dir="ltr" className="mono rounded bg-strip px-1 py-px">/login</code></li>
      </ol>
      <span dir="auto" className="text-muted">{t("layout.cli.subscription")}</span>
    </div>
  );
}

/** "Check again": asks the server to run `claude auth status` now; the answer comes back on the live channel too. */
function useRecheck() {
  const { id } = useProject();
  const [busy, setBusy] = useState(false);
  const recheck = async () => {
    if (busy) return;
    setBusy(true);
    try { await refreshCli(id); } catch { /* the live channel keeps the last state */ } finally { setBusy(false); }
  };
  return { busy, recheck };
}

/** The header chip, always shown: a green dot and "CLI" when signed in, a grey dot while unknown, a red dot and a short title of
 * the problem when New session cannot run (src/lib/cliChip.mjs). A click opens the state, "Check again" and, on a problem, the fix. */
export function CliAuthChip() {
  const t = useT();
  const { cliAuth } = useInbox();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const { busy, recheck } = useRecheck();
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const chip = cliChip(cliAuth);
  const label = t(chip.label);
  const title = chip.tone === "ok" && cliAuth?.method ? t("layout.cli.okVia", { method: cliAuth.method }) : t(chip.title);
  const look = chip.tone === "error"
    ? "border-error-500/40 bg-error-500/10 text-error-700 hover:bg-error-500/15 dark:text-error-300"
    : "border-line bg-transparent text-gray-700 hover:bg-strip dark:text-gray-300";
  const dot = chip.tone === "ok" ? "bg-success-500" : chip.tone === "error" ? "bg-error-500" : "bg-gray-400 dark:bg-gray-500";
  return (
    <div className="relative shrink-0" ref={box}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-haspopup="dialog" title={title} aria-label={`${label}: ${title}`}
        data-cli={chip.tone} className={`flex h-7 max-w-[40vw] items-center gap-1.5 rounded-lg border px-2 text-theme-xs font-medium sm:max-w-none ${look}`}>
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${dot}`} />
        <span className="min-w-0 truncate">{label}</span>
      </button>
      {open && (
        <div role="dialog" aria-label={title}
          className="fixed inset-x-2 top-11 z-[70] grid gap-2.5 sm:absolute sm:inset-x-auto sm:end-0 sm:top-full sm:mt-1.5 sm:w-80 rounded-xl border border-line bg-[var(--pop)] p-3 shadow-[var(--shadow-modal)]">
          <p className="m-0 flex items-center gap-1.5 text-theme-sm font-semibold text-gray-800 dark:text-white/90">
            <span aria-hidden className={`size-2 shrink-0 rounded-full ${dot}`} />{title}
          </p>
          {cliAuth && cliBlocked(cliAuth) && <CliAuthFix auth={cliAuth} />}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-tonal" onClick={() => void recheck()} disabled={busy}>
              <Icon name={busy ? "loader" : "refresh"} className={`s14 ${busy ? "animate-spin" : ""}`} />{t("layout.cli.recheck")}
            </button>
            <Link href="/settings?tab=notifications" className="text-theme-xs font-medium text-brand-700 hover:underline dark:text-brand-300" onClick={() => setOpen(false)}>
              {t("layout.cli.settings")}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

/** Settings -> Session context: the state in words; the fix when it blocks New session. */
export function CliAuthStatus() {
  const t = useT();
  const { cliAuth } = useInbox();
  const { busy, recheck } = useRecheck();
  const s = cliAuth?.state ?? "checking";
  const tone = cliBlocked(cliAuth) ? "text-error-700 dark:text-error-300" : s === "ok" ? "text-success-700 dark:text-success-400" : "text-gray-600 dark:text-gray-400";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span dir="auto" className={`flex min-w-0 items-center gap-1.5 text-theme-sm font-medium ${tone}`}>
          <Icon name={s === "ok" ? "check" : s === "checking" || s === "unknown" ? "help" : "alert"} className="s14 shrink-0" />
          {t(`layout.cli.state.${s}`)}
          {s === "ok" && cliAuth?.method && <code dir="ltr" className="mono rounded bg-strip px-1 py-px text-theme-xs text-gray-600 dark:text-gray-400">{cliAuth.method}</code>}
        </span>
        <button type="button" className="btn btn-ghost" onClick={() => void recheck()} disabled={busy}>
          <Icon name={busy ? "loader" : "refresh"} className={`s14 ${busy ? "animate-spin" : ""}`} />{t("layout.cli.recheck")}
        </button>
      </div>
      {cliAuth && cliBlocked(cliAuth) && <CliAuthFix auth={cliAuth} />}
    </div>
  );
}
