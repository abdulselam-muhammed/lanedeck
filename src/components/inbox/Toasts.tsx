"use client";
import { useInbox } from "./InboxContext";

const EDGE = { "": "", done: "", question: "" } as const;

/** Toasts: quiet raised cards above the status bar, newest on top, 9 s each; a click opens the file it is about. */
export default function Toasts() {
  const { toasts, dismissToast, select } = useInbox();
  return (
    <div aria-live="polite" className="fixed bottom-9 start-4 z-99999 grid w-[min(380px,calc(100vw-32px))] gap-2">
      {toasts.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => {
            if (t.act) t.act();
            else if (t.key) select(t.key);
            dismissToast(t.id);
          }}
          className={`toast-in grid gap-0.5 rounded-xl border border-line bg-pop px-3.5 py-2.5 text-start shadow-theme-lg transition-colors hover:border-gray-300 dark:hover:border-white/[0.14] ${EDGE[t.kind]}`}
        >
          <b dir="auto" className="text-theme-sm font-semibold text-gray-800 dark:text-white/90">
            {t.title}
          </b>
          {t.body && (
            <span dir="auto" className="text-theme-xs text-gray-500 dark:text-gray-400">
              {t.body}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
