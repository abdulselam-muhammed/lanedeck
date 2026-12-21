"use client";
// The files map's reader: a large dark modal over the map. A markdown file (or a folder's README / CLAUDE.md / AGENTS.md) is read through
// GET /api/p/:p/git/file and rendered by the inbox's safe markdown renderer (everything escaped first); a link inside it to another file of
// the repo opens that file here instead of leaving the page. Any other file shows its last commits (GET .../git/tree?log=) with a way into
// History. Close with the x button, Esc or a click outside. Dark in both themes (the `.dark` scope gives it the dark tokens).
import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/inbox/IconSprite";
import OpenInCode from "@/components/code/OpenInCode";
import { useProject, useT } from "@/context/ConfigContext";
import { gitGet } from "@/lib/git/api";
import { isDoc, type DocFile, type PathCommit } from "@/lib/git/tree";
import { md } from "@/lib/inbox/markdown";
import { ago } from "@/lib/inbox/model";

/** Every block the renderer writes gets dir="auto": an Arabic paragraph reads right to left next to an English one. */
const autoDir = (html: string) => html.replace(/<(p|h[1-4]|li|blockquote|td|th)>/g, '<$1 dir="auto">');

/**
 * The doc's links made clickable for the renderer (outside code fences): a bare relative target (`setup.md`) gets a "./" (the renderer
 * links only explicit paths), a `[[wikilink]]` / `[[name|alias]]` becomes a "./name#wiki" link the map resolves by path or by name.
 */
export function linkable(text: string): string {
  let fence = false;
  return text
    .split("\n")
    .map((l) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      if (fence || /^\s*(```|~~~)/.test(l)) return l;
      return l
        .replace(/\]\((?![a-z][a-z0-9+.-]*:|[./#])([^)\s]+)\)/gi, "](./$1)")
        .replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+))?\]\]/g, (_, name: string, alias?: string) => `[${(alias ?? name).trim()}](./${encodeURI(name.trim().replace(/#.*$/, ""))}#wiki)`);
    })
    .join("\n");
}

export default function DocReader({ path, resolve, onOpen, onClose }: { path: string; resolve: (from: string, href: string) => string | null; onOpen: (path: string) => void; onClose: () => void }) {
  const t = useT();
  const { id: pid, base } = useProject();
  const doc = isDoc(path);
  const [file, setFile] = useState<DocFile | null>(null);
  const [commits, setCommits] = useState<PathCommit[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let dead = false;
    setFile(null);
    setCommits(null);
    setErr(null);
    body.current?.scrollTo(0, 0);
    if (doc)
      gitGet<DocFile>(pid, `file?path=${encodeURIComponent(path)}`)
        .then((d) => !dead && setFile(d))
        .catch((e) => !dead && setErr(String((e as Error).message || e)));
    else
      gitGet<{ commits: PathCommit[] }>(pid, `tree?log=${encodeURIComponent(path)}`)
        .then((r) => !dead && setCommits(r.commits))
        .catch(() => !dead && setCommits([]));
    return () => {
      dead = true;
    };
  }, [pid, path, doc]);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => {
      window.removeEventListener("keydown", on);
      prev?.focus?.();
    };
  }, [onClose]);

  const html = useMemo(() => (file ? autoDir(md(linkable(file.text.replace(/\r\n?/g, "\n")))) : ""), [file]);

  /** A link to a file of the repo opens it in this reader (a missing one does nothing); a web link opens in a new tab as written. */
  const onBodyClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    const href = a?.getAttribute("href") ?? "";
    if (!a || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return;
    e.preventDefault();
    const target = resolve(path, href);
    if (target != null) onOpen(target);
  };

  const history = commits?.[0] ? `${base}/git?sha=${commits[0].sha}` : `${base}/git`;
  return (
    <div className="dark fixed inset-0 z-[100000] grid place-items-center bg-black/60 p-2 backdrop-blur-[2px] sm:p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="fmap-reader-title" className="flex h-[min(88dvh,900px)] w-full max-w-4xl min-w-0 flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0d1733] text-gray-100 shadow-2xl">
        <div className="flex items-start gap-3 border-b border-white/10 px-4 py-3 sm:px-5">
          <Icon name={doc ? "file-text" : "git-branch"} className="s16 mt-1 shrink-0 text-[#ff9230]" />
          <h2 id="fmap-reader-title" dir="ltr" className="mono min-w-0 flex-1 break-all text-start text-theme-sm font-semibold text-white">
            {path}
          </h2>
          <OpenInCode path={path} className="h-8 rounded-md px-2 text-theme-xs font-medium text-gray-300 hover:bg-white/10 hover:text-white" />
          <button ref={closeBtn} type="button" onClick={onClose} aria-label={t("fmap.close")} title={t("fmap.close")} className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-gray-300 hover:bg-white/10 hover:text-white">
            <Icon name="x" className="s16" />
          </button>
        </div>
        <div ref={body} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-7 sm:py-6">
          {doc ? (
            err ? (
              <p className="text-theme-sm text-gray-300">{t("fmap.reader.failed")}</p>
            ) : !file ? (
              <p className="text-theme-sm text-gray-400">{t("fmap.reader.loading")}</p>
            ) : (
              <>
                {file.truncated && (
                  <p role="status" className="mb-3 rounded-md bg-warning-500/15 px-3 py-1.5 text-theme-xs text-warning-300">
                    {t("fmap.reader.truncated")}
                  </p>
                )}
                {/* safe: md() escapes the text first and only writes its own tags */}
                <div className="md-doc fmap-doc" onClick={onBodyClick} dangerouslySetInnerHTML={{ __html: html }} />
              </>
            )
          ) : (
            <section>
              <h3 className="mb-2 text-theme-sm font-semibold text-white">{t("fmap.commits")}</h3>
              {commits == null ? (
                <p className="text-theme-sm text-gray-400">{t("fmap.reader.loading")}</p>
              ) : commits.length === 0 ? (
                <p className="text-theme-sm text-gray-400">{t("fmap.noCommits")}</p>
              ) : (
                <ul className="grid gap-1.5">
                  {commits.map((c) => (
                    <li key={c.sha}>
                      <Link href={`${base}/git?sha=${c.sha}`} className="block rounded-lg border border-white/10 px-3 py-2 hover:bg-white/5">
                        <span dir="auto" className="block text-theme-sm text-gray-100">
                          {c.subject}
                        </span>
                        <span className="mt-0.5 flex min-w-0 items-center gap-2 text-theme-xs text-gray-400">
                          <span className="mono shrink-0">{c.sha.slice(0, 7)}</span>
                          <span className="truncate">
                            {c.author} · {ago(c.at)}
                          </span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              <Link href={history} className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-theme-xs font-semibold text-[#14234f] hover:bg-gray-100">
                <Icon name="git-branch" className="s14" />
                {t("fmap.showInHistory")}
              </Link>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
