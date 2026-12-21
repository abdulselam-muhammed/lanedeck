// The Projects page's client side: the answer shapes of /api/p/<id>/projects (server/projects/projects.mjs) and the calls. Nothing
// polls: a page asks when it opens, on Refresh and after a write. Writes carry the Settings CSRF token (fetched once, asked again
// after a refusal), like LD Code's save.
import { api as settingsApi } from "@/lib/settings";

export type ApiError = { code: string; text: string; fix?: string };
export type ProjectRow = { id: string; number: number; title: string; description: string; closed: boolean; url: string; updated: string | null; items: number; linked: boolean };
export type ProjectList = { at: number; repo: string; owner: { login: string; type: string }; projects: ProjectRow[] };
export type Option = { id: string; name: string; color: string; description: string };
export type Field = { id: string; name: string; type: string; options?: Option[] };
export type Value = { kind: "select" | "text" | "number" | "date" | "iteration"; text: string; optionId?: string };
export type Item = {
  id: string;
  type: "ISSUE" | "PULL_REQUEST" | "DRAFT_ISSUE" | "REDACTED";
  number: number | null;
  title: string;
  state: "open" | "closed" | "merged" | "draft" | null;
  url: string | null;
  repo: string | null;
  assignees: { login: string; avatar: string | null }[];
  labels: { name: string; color: string }[];
  linked: { number: number; url: string; state: string }[];
  values: Record<string, Value>;
};
export type Board = { at: number; repo: string; project: ProjectRow; fields: Field[]; items: Item[]; total: number; truncated: boolean };
export type Candidate = { number: number; title: string; state: string; isPr: boolean };

async function call<T>(url: string, init?: RequestInit, signal?: AbortSignal): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  try {
    const r = await fetch(url, { cache: "no-store", signal, ...init });
    const j = (await r.json()) as Partial<T> & { error?: ApiError };
    if (j.error) return { ok: false, error: j.error };
    if (!r.ok) return { ok: false, error: { code: "failed", text: String(r.status) } };
    return { ok: true, data: j as T };
  } catch (e) {
    if ((e as Error)?.name === "AbortError") return { ok: false, error: { code: "aborted", text: "" } };
    return { ok: false, error: { code: "unreachable", text: "" } };
  }
}

let csrf: Promise<string> | null = null;
const token = () => (csrf ??= settingsApi.csrf().then((r) => r.csrf).catch((e) => { csrf = null; throw e; }));

async function write<T>(url: string, body: unknown) {
  let t = "";
  try { t = await token(); } catch { return { ok: false as const, error: { code: "not-allowed", text: "" } }; }
  const r = await call<T>(url, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": t }, body: JSON.stringify(body) });
  if (!r.ok && r.error.code === "not-allowed") csrf = null;
  return r;
}

export const projectsApi = (pid: string) => {
  const base = `/api/p/${encodeURIComponent(pid)}/projects`;
  return {
    list: (refresh: boolean, signal?: AbortSignal) => call<ProjectList>(`${base}${refresh ? "?refresh=1" : ""}`, undefined, signal),
    one: (id: string, refresh: boolean, signal?: AbortSignal) => call<Board>(`${base}/${encodeURIComponent(id)}${refresh ? "?refresh=1" : ""}`, undefined, signal),
    search: (q: string, signal?: AbortSignal) => call<{ items: Candidate[] }>(`${base}/search?${new URLSearchParams({ q })}`, undefined, signal),
    create: (title: string) => write<{ ok: true; project: ProjectRow; partial?: boolean }>(base, { title }),
    move: (id: string, itemId: string, fieldId: string, optionId: string) => write<{ ok: true }>(`${base}/${encodeURIComponent(id)}/move`, { itemId, fieldId, optionId }),
    addIssue: (id: string, number: number) => write<{ ok: true; itemId: string | null }>(`${base}/${encodeURIComponent(id)}/items`, { number }),
    addDraft: (id: string, title: string) => write<{ ok: true; itemId: string | null }>(`${base}/${encodeURIComponent(id)}/items`, { title }),
  };
};
