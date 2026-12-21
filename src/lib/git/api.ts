// fetch helper for /api/p/:p/git/*: the answer, or an Error carrying the server's localized message.
export async function gitGet<T>(pid: string, path: string): Promise<T> {
  // "no-cache": an answer with an ETag (the files map) is revalidated (304 when unchanged); the others are sent no-store anyway
  const r = await fetch(`/api/p/${pid}/git/${path}`, { cache: "no-cache" });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.message || String(r.status));
  return j as T;
}
