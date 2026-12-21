// A guard against late answers: every request takes a ticket, and only the newest ticket may write its answer to the page.
// A slow answer for an old filter then cannot overwrite the list of a newer one.

/** Make a guard: `next()` hands out a ticket (and retires all older ones), `isLatest(t)` says whether it is still the newest. */
export function createLatest() {
  let n = 0;
  return {
    next: () => ++n,
    isLatest: (ticket) => ticket === n,
  };
}
