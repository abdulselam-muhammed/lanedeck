// One `git fetch` for many refspecs, tolerant of refs that vanished between listing and fetching
// (a PR merged/closed and its branch deleted meanwhile). Git aborts with "couldn't find remote ref X";
// we drop the named specs and retry with the rest. Normal case: exactly one git call.
const MISSING = /couldn't find remote ref (\S+)/g;

/** Source ref of a refspec: "+refs/heads/a:refs/viewer/base/a" -> "refs/heads/a". */
const srcOf = (spec) => spec.replace(/^\+/, '').split(':')[0];

/**
 * @param run  async (args) => { code, out, err }  (the git call, args after `fetch ... origin`)
 * @returns { res, missing }  res = the last git result; missing = specs that were dropped
 */
export async function fetchSkippingMissing(run, specs) {
  let left = [...specs];
  const missing = [];
  for (;;) {
    const res = await run(left);
    if (res.code === 0 || !left.length) return { res, missing };
    const named = new Set([...String(res.err).matchAll(MISSING)].map((m) => m[1]));
    const drop = left.filter((s) => named.has(srcOf(s)));
    if (!drop.length) return { res, missing }; // some other failure: surface it
    missing.push(...drop);
    left = left.filter((s) => !drop.includes(s));
    if (!left.length) return { res: { code: 0, out: '', err: '' }, missing };
  }
}
