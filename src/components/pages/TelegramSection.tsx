"use client";
// Settings -> Projects -> <project> -> Telegram: this project's OWN bot (one bot = one project). Steps, the token field, Connect (getMe),
// the one-time pairing code and link, what the bot sends (no toggles since #104: it is quiet), a test message and Disconnect. Everything goes through /api/telegram
// (server/telegram/http.mjs); the token is only ever sent to the server, never read back (the status has `tokenSet`, nothing more).
// "Chat with the AI" (#90, off by default): the toggle, the timeout, what runs now and the latest runs (server/telegram/chat.mjs).
// Since #95 a free message goes to the project's lanedeck assistant (server/telegram/botagent.mjs); "Reset assistant" = /new.
import React, { useCallback, useEffect, useState } from "react";
import { useT } from "@/context/ConfigContext";
import { useConfirm } from "@/components/ui/dialog/DialogProvider";
import { Card, CardHead } from "@/components/inbox/bits";
import { announceTelegram } from "@/lib/telegram/useTelegramStatus";

type ChatRun = { at: number; title: string; ok: boolean; error: string | null; ms: number; tools: number };
type Chat = { enabled: boolean; timeoutMin: number; running: { title: string; since: number } | null; queued: number; log: ChatRun[]; agent?: { session: boolean } | null };
type Status = {
  tokenSet: boolean; connected: boolean; username?: string | null; botName?: string | null; paired?: boolean; invalid?: boolean;
  pairCode?: string | null; pairLink?: string | null; pairExpired?: boolean; chat?: Chat;
};
const btn = "btn";

async function call(method: "GET" | "POST", url: string, csrf: string, body?: unknown): Promise<{ ok: boolean; body: { error?: string; status?: Status; projects?: Record<string, Status> } }> {
  try {
    const r = await fetch(url, { method, cache: "no-store", headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { ok: r.ok, body: await r.json().catch(() => ({})) };
  } catch { return { ok: false, body: { error: "network" } }; }
}

export default function TelegramSection({ project, csrf, saved = true }: { project: string; csrf: string; saved?: boolean }) {
  const t = useT();
  const confirm = useConfirm();
  const [st, setSt0] = useState<Status | null>(null);
  // every status update also tells the sidebar dot
  const setSt = useCallback((s: Status | null) => { setSt0(s); announceTelegram(project, s); }, [project]);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [timeout, setTimeoutMin] = useState("");

  const refresh = useCallback(async () => {
    const r = await call("GET", "/api/telegram", csrf);
    if (r.ok && r.body.projects) setSt(r.body.projects[project] ?? null);
  }, [csrf, project, setSt]);
  useEffect(() => { if (csrf) void refresh(); }, [csrf, refresh]);
  // while the pairing code is shown, look for the moment the chat pairs
  const waiting = !!st?.connected && !st.paired && !!st.pairCode;
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => { void refresh(); }, 3000);
    return () => clearInterval(id);
  }, [waiting, refresh]);

  const act = async (name: string, route: string, body: Record<string, unknown>, okText?: string) => {
    setBusy(name); setMsg(null);
    const r = await call("POST", `/api/telegram/${route}`, csrf, { project, ...body });
    if (r.ok) { if (r.body.status) setSt(r.body.status); if (okText) setMsg({ kind: "ok", text: okText }); }
    else setMsg({ kind: "err", text: t(`telegram.err.${r.body.error ?? "failed"}`) });
    setBusy(null);
    return r.ok;
  };

  // while an answer runs or waits in the queue, keep its line fresh
  const live = !!st?.chat?.running || (st?.chat?.queued ?? 0) > 0;
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => { void refresh(); }, 5000);
    return () => clearInterval(id);
  }, [live, refresh]);
  const chatMin = st?.chat?.timeoutMin ?? 15;
  useEffect(() => { setTimeoutMin(String(chatMin)); }, [chatMin]);
  const saveChat = (enabled: boolean, min: number) => act("chat", "chat", { enabled, timeoutMin: min });
  const commitTimeout = () => {
    const n = Number(timeout);
    if (!Number.isInteger(n) || n < 1 || n > 120) { setTimeoutMin(String(chatMin)); return; }
    if (n !== chatMin) void saveChat(!!st?.chat?.enabled, n);
  };

  const s = st;
  const connected = !!s?.connected;
  return (
    <Card>
      <CardHead title={t("telegram.title")} desc={t("telegram.desc")} />
      <div className="grid gap-3 border-t border-line p-3 text-theme-sm">
        {!saved ? (
          <p className="text-muted">{t("telegram.saveFirst")}</p>
        ) : !connected ? (
          <>
            <ol className="grid gap-1 text-muted">
              {(["step1", "step2", "step3"] as const).map((k) => <li key={k}>{t(`telegram.${k}`)}</li>)}
            </ol>
            <label className="grid gap-1">
              <span className="text-theme-xs font-medium text-gray-500 dark:text-gray-400">{t("telegram.token")}</span>
              <input type="password" autoComplete="off" spellCheck={false} dir="ltr" value={token} onChange={(e) => setToken(e.target.value)} placeholder="123456:ABC..."
                className="mono h-8 w-full rounded-lg border border-line bg-transparent px-2.5 text-theme-sm text-gray-800 placeholder:text-gray-400 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100" />
              <span className="text-theme-xs text-muted">{t("telegram.tokenHint")}</span>
            </label>
            <div>
              <button className={`${btn} btn-solid`} disabled={!token.trim() || busy !== null} onClick={async () => { if (await act("connect", "connect", { token: token.trim() })) setToken(""); }}>
                {busy === "connect" ? t("telegram.connecting") : t("telegram.connect")}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="flex flex-wrap items-center gap-2">
              <strong className="mono" dir="ltr">@{s?.username}</strong>
              <span className={`rounded-full px-2 py-0.5 text-theme-xs ${s?.paired ? "bg-success-50 text-success-700 dark:bg-success-500/15 dark:text-success-400" : "bg-strip text-muted"}`}>
                {s?.paired ? t("telegram.paired") : t("telegram.notPaired")}
              </span>
            </p>
            {s?.invalid && <p role="alert" className="rounded-lg bg-error-50 px-3 py-2 text-error-700 dark:bg-error-500/15 dark:text-error-400">{t("telegram.invalid")}</p>}
            {!s?.paired && (
              <div className="grid gap-2 rounded-lg border border-line bg-strip p-3">
                <strong>{t("telegram.pairTitle")}</strong>
                <p className="text-muted">{t("telegram.step4")}</p>
                {s?.pairCode ? (
                  <>
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="text-theme-xs text-muted">{t("telegram.pairCode")}</span>
                      <code className="mono rounded-md bg-card px-2 py-1 font-semibold" dir="ltr">{s.pairCode}</code>
                    </p>
                    {s.pairLink && <a className="mono break-all text-brand-600 underline dark:text-brand-300" dir="ltr" href={s.pairLink} target="_blank" rel="noreferrer noopener">{s.pairLink}</a>}
                  </>
                ) : <p className="text-muted">{s?.pairExpired ? t("telegram.pairExpired") : ""}</p>}
                <p className="text-theme-xs text-muted">{t("telegram.pairHint")}</p>
                <div><button className={`${btn} btn-ghost`} disabled={busy !== null} onClick={() => act("code", "code", {})}>{t("telegram.pairNew")}</button></div>
              </div>
            )}
            <div className="grid gap-1 rounded-lg border border-line bg-strip p-3">
              <strong>{t("telegram.quietTitle")}</strong>
              <ul className="list-disc ps-5 text-muted">
                {(["quiet1", "quiet2", "quiet3"] as const).map((k) => <li key={k}>{t(`telegram.${k}`)}</li>)}
              </ul>
              <p className="text-theme-xs text-muted">{t("telegram.quietNote")}</p>
            </div>
            <ChatBlock chat={s?.chat} busy={busy !== null} timeout={timeout} setTimeoutMin={setTimeoutMin} commitTimeout={commitTimeout} onToggle={(on) => saveChat(on, chatMin)}
              onReset={() => act("reset", "reset", {}, t("telegram.chat.agentResetDone"))} />
            <div className="flex flex-wrap gap-2">
              <button className={`${btn} btn-tonal`} disabled={!s?.paired || busy !== null} onClick={() => act("test", "test", {}, t("telegram.sent"))}>{t("telegram.test")}</button>
              <button className={`${btn} btn-ghost`} disabled={busy !== null} onClick={async () => {
                if (await confirm({ title: t("telegram.disconnectTitle"), body: t("telegram.disconnectBody"), confirmLabel: t("telegram.disconnectDo"), tone: "danger", icon: "x" })) await act("disconnect", "disconnect", {});
              }}>{t("telegram.disconnect")}</button>
            </div>
          </>
        )}
        {msg && <p role={msg.kind === "err" ? "alert" : "status"} className={msg.kind === "err" ? "text-error-600 dark:text-error-400" : "text-success-700 dark:text-success-400"}>{msg.text}</p>}
      </div>
    </Card>
  );
}

/** "Chat with the AI": off by default; one line says what it does, then how messages are routed, the permission rule and the limit. */
function ChatBlock({ chat, busy, timeout, setTimeoutMin, commitTimeout, onToggle, onReset }: {
  chat?: Chat; busy: boolean; timeout: string; setTimeoutMin: (v: string) => void; commitTimeout: () => void; onToggle: (on: boolean) => void; onReset: () => void;
}) {
  const t = useT();
  const on = !!chat?.enabled;
  const time = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const secs = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;
  return (
    <div className="grid gap-2 rounded-lg border border-line p-3">
      <strong>{t("telegram.chat.title")}</strong>
      <label className="inline-flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 rounded border-line text-brand-500 focus:ring-brand-500/30" checked={on} disabled={busy} onChange={(e) => onToggle(e.target.checked)} />
        <span className="min-w-0">{t("telegram.chat.allow")}</span>
      </label>
      <p className="text-theme-xs text-muted">{t("telegram.chat.allowHint")}</p>
      {on && (
        <>
          <p className="text-theme-xs text-muted">{t("telegram.chat.how")}</p>
          {chat?.agent && (
            <div className="flex flex-wrap items-center gap-2">
              <button className={`${btn} btn-ghost`} disabled={busy || !chat.agent.session} onClick={onReset}>{t("telegram.chat.agentReset")}</button>
              {!chat.agent.session && <span className="text-theme-xs text-muted">{t("telegram.chat.agentNone")}</span>}
            </div>
          )}
          <label className="flex flex-wrap items-center gap-2">
            <span className="text-theme-xs font-medium text-gray-500 dark:text-gray-400">{t("telegram.chat.timeout")}</span>
            <input type="number" min={1} max={120} step={1} inputMode="numeric" dir="ltr" value={timeout} disabled={busy}
              onChange={(e) => setTimeoutMin(e.target.value)} onBlur={commitTimeout} onKeyDown={(e) => { if (e.key === "Enter") commitTimeout(); }}
              className="mono h-8 w-20 rounded-lg border border-line bg-transparent px-2 text-theme-sm text-gray-800 focus:border-brand-300 focus:outline-hidden focus:ring-2 focus:ring-brand-500/10 dark:text-gray-100" />
          </label>
          <p className="text-theme-xs text-muted">{t("telegram.chat.perms")}</p>
          {chat?.running && <p className="break-words">{t("telegram.chat.running", { name: chat.running.title })}</p>}
          {(chat?.queued ?? 0) > 0 && <p>{t("telegram.chat.queued", { n: chat?.queued ?? 0 })}</p>}
          <div className="grid gap-1">
            <span className="text-theme-xs font-medium text-gray-500 dark:text-gray-400">{t("telegram.chat.log")}</span>
            {chat?.log.length ? (
              <ul className="grid gap-1 text-theme-xs">
                {chat.log.map((r, i) => (
                  <li key={`${r.at}-${i}`} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="mono text-muted" dir="ltr">{time(r.at)}</span>
                    <span className="min-w-0 break-words">{r.title}</span>
                    <span className={r.ok ? "text-success-700 dark:text-success-400" : "text-error-600 dark:text-error-400"}>{r.ok ? t("telegram.chat.ok") : t("telegram.chat.failed", { reason: r.error ?? "error" })}</span>
                    <span className="mono text-muted" dir="ltr">{secs(r.ms)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-theme-xs text-muted">{t("telegram.chat.none")}</p>}
          </div>
        </>
      )}
      <p className="text-theme-xs text-muted">{t("telegram.chat.limit")}</p>
    </div>
  );
}
