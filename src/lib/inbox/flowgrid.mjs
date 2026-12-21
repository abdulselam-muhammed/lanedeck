// Where the work map's automatic layout puts things, by reading direction. Pure, so it is unit-tested (tests/flowgrid.test.mjs).

/** The x of the j-th stage of a row of `cols` columns: the first stage starts on the reading side (left in LTR, right in RTL). */
export const stageX = (j, cols, step, rtl) => (rtl ? cols - 1 - j : j) * step;

/** The pan x of a box { x, w } at zoom k in a view vw wide: centred, or, when it is too wide, with the first stage's side in view. */
export function fitX(box, k, vw, pad, rtl) {
  if (box.w * k <= vw - 2 * pad) return (vw - box.w * k) / 2 - box.x * k;
  return rtl ? vw - pad - (box.x + box.w) * k : pad - box.x * k;
}
