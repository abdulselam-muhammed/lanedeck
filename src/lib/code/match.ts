// Find a file by name (LD Code's quick open and explorer filter): every space-separated word must be in the path, or its letters
// in order; a hit in the file name ranks above one in the folders, a name that starts with the query above one that contains it,
// shorter paths first.

/** The letters of `q` appear in `s` in order (s and q lower case). */
const subsequence = (s: string, q: string) => {
  let i = 0;
  for (const c of s) if (c === q[i] && ++i === q.length) return true;
  return q.length === 0;
};

export function rankFiles(files: string[], query: string, limit = 50): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return files.slice(0, limit);
  const scored: [number, string][] = [];
  for (const f of files) {
    const low = f.toLowerCase();
    const name = low.slice(low.lastIndexOf("/") + 1);
    let score = 0;
    let ok = true;
    for (const w of words) {
      if (name.startsWith(w)) score += 0;
      else if (name.includes(w)) score += 1;
      else if (low.includes(w)) score += 3;
      else if (subsequence(name, w)) score += 4;
      else if (subsequence(low, w)) score += 6;
      else { ok = false; break; }
    }
    if (ok) scored.push([score * 1000 + Math.min(999, f.length), f]);
  }
  scored.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
  return scored.slice(0, limit).map((x) => x[1]);
}
