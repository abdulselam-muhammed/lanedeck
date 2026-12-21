// LD Code's client side of /api/p/:p/code/* (server/code/code.mjs): the folder listing, the file list for quick open, one file, and
// the guarded save (the Settings CSRF token from /api/settings/csrf, fetched once per page). A refusal is a CodeError carrying the
// server's code (its text is the page's `code.err.<code>`) and its extra fields (the current sha of a conflict, the size cap...).
import { api as settingsApi } from "@/lib/settings";

export type GitLetter = "M" | "A" | "D" | "R" | "U" | "?" | null;
export type Entry = { name: string; kind: "dir" | "file" | "link"; size: number; mtime: number; git: GitLetter; ignored: boolean; changed: boolean; gone?: boolean };
export type Listing = { dir: string; git: boolean; entries: Entry[]; more: number; ignoredShown: boolean };
export type FileList = { files: string[]; truncated: boolean };
export type CodeFile = {
  path: string; content: string; sha: string; mtime: number; size: number;
  eol: "lf" | "crlf"; mixed: boolean; bom: boolean; encoding: "utf-8"; git: GitLetter; ignored: boolean; canWrite: boolean;
};
export type Saved = { ok: true; sha: string; mtime: number; size: number; unchanged?: boolean };

export class CodeError extends Error {
  constructor(public code: string, public status: number, public extra: Record<string, unknown> = {}) {
    super(code);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, { cache: "no-store", ...init });
  } catch {
    throw new CodeError("failed", 0);
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const { error, ...extra } = (j ?? {}) as { error?: string };
    throw new CodeError(typeof error === "string" ? error : "failed", r.status, extra);
  }
  return j as T;
}

const base = (pid: string) => `/api/p/${encodeURIComponent(pid)}/code`;
export const listDir = (pid: string, dir: string, ignored: boolean) => call<Listing>(`${base(pid)}/tree?${new URLSearchParams({ dir, ...(ignored ? { ignored: "1" } : {}) })}`);
export const listFiles = (pid: string) => call<FileList>(`${base(pid)}/files`);
export const readFile = (pid: string, path: string) => call<CodeFile>(`${base(pid)}/file?${new URLSearchParams({ path })}`);

let csrf: Promise<string> | null = null;
/** The CSRF token of the local-only writes (the same one Settings uses); asked once, asked again after a refusal. */
const token = () => (csrf ??= settingsApi.csrf().then((r) => r.csrf).catch((e) => { csrf = null; throw e; }));

export async function saveFile(pid: string, path: string, content: string, baseSha: string): Promise<Saved> {
  let t = "";
  try { t = await token(); } catch { throw new CodeError("not-allowed", 403); }
  try {
    return await call<Saved>(`${base(pid)}/save`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": t }, body: JSON.stringify({ path, content, baseSha }) });
  } catch (e) {
    if (e instanceof CodeError && e.code === "not-allowed") csrf = null;
    throw e;
  }
}

/** The editor's line breaks are "\n" whatever the file uses: compare and show texts the same way. */
export const normalize = (s: string) => s.replace(/\r\n?/g, "\n");

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

/** The localized text of a refusal. */
export function errText(t: (k: string, v?: Record<string, string | number>) => string, e: unknown): string {
  const c = e instanceof CodeError ? e : new CodeError("failed", 0);
  const max = typeof c.extra.max === "number" ? fmtSize(c.extra.max) : "2 MB";
  const known = /^[\w-]+$/.test(c.code) ? t(`code.err.${c.code}`, { max }) : "";
  return known && !known.startsWith("code.err.") ? known : t("code.err.failed");
}
