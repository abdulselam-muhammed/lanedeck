// The Issues page's client side: the answer shapes of /api/p/<id>/issues (server/issues/issues.mjs) and the calls. Nothing here
// polls: a page asks when it opens, when a filter changes, on Refresh and when the tab comes back after a while.

export type Label = { name: string; color: string };
export type Issue = {
  number: number;
  title: string;
  state: "open" | "closed";
  stateReason: string | null;
  author: string | null;
  bot: boolean;
  assignees: string[];
  labels: Label[];
  comments: number;
  created: string | null;
  updated: string | null;
  closed: string | null;
  milestone: string | null;
  locked: boolean;
  url: string;
};
export type ApiError = { code: string; text: string };
export type IssueList = {
  at: number;
  repo: string;
  items: Issue[];
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  counts: { open: number | null; closed: number | null };
  incomplete: boolean;
};
export type Comment = { id: number; author: string | null; bot: boolean; at: string | null; edited: string | null; body: string; assoc: string | null; url: string };
export type Ref = { number: number; title: string; url: string; state: "open" | "closed" | "merged"; pr: boolean; repo: string | null };
export type TimelineRow = {
  type: string;
  by: string | null;
  at: string | null;
  label?: Label;
  assignee?: string;
  milestone?: string;
  rename?: { from: string; to: string };
  reason?: string;
  ref?: Ref;
};
export type IssueDetail = {
  at: number;
  repo: string;
  issue: Issue & { body: string; isPr: boolean };
  comments: { items: Comment[]; page: number; hasMore: boolean; error: ApiError | null };
  timeline: TimelineRow[];
  linked: Ref[];
  timelineError: ApiError | null;
};
export type Filters = { state: "open" | "closed" | "all"; q: string; labels: string[]; assignee: boolean; author: boolean };
export const NO_FILTERS: Filters = { state: "open", q: "", labels: [], assignee: false, author: false };

/** The query string of a list question. */
export function listQuery(f: Filters, page: number, refresh = false): string {
  const p = new URLSearchParams({ state: f.state, page: String(page) });
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.labels.length) p.set("label", f.labels.join(","));
  if (f.assignee) p.set("assignee", "me");
  if (f.author) p.set("author", "me");
  if (refresh) p.set("refresh", "1");
  return p.toString();
}

type Body<T> = Partial<T> & { error?: ApiError };
async function call<T>(url: string, init?: RequestInit, signal?: AbortSignal): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  try {
    const r = await fetch(url, { cache: "no-store", signal, ...init });
    const j = (await r.json()) as Body<T>;
    if (j.error) return { ok: false, error: j.error };
    if (!r.ok) return { ok: false, error: { code: "failed", text: String(r.status) } };
    return { ok: true, data: j as T };
  } catch (e) {
    if ((e as Error)?.name === "AbortError") return { ok: false, error: { code: "aborted", text: "" } };
    return { ok: false, error: { code: "unreachable", text: "" } };
  }
}

export const issuesApi = (pid: string) => ({
  list: (f: Filters, page: number, refresh: boolean, signal?: AbortSignal) => call<IssueList>(`/api/p/${pid}/issues?${listQuery(f, page, refresh)}`, undefined, signal),
  one: (n: number, page: number, refresh: boolean, signal?: AbortSignal) => call<IssueDetail>(`/api/p/${pid}/issues/${n}?page=${page}${refresh ? "&refresh=1" : ""}`, undefined, signal),
  labels: (signal?: AbortSignal) => call<{ labels: (Label & { description: string })[] }>(`/api/p/${pid}/issues/labels`, undefined, signal),
  create: (v: { title: string; body: string; labels: string[] }) =>
    call<{ ok: true; issue: Issue & { body: string } }>(`/api/p/${pid}/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(v) }),
});
