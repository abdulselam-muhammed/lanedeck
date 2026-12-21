// The pure rules of the board view: which field the columns come from, what is in each column, the keyword/assignee/label filter and
// the optimistic move. No React here; tests/projects-board.test.mjs drives it.

/** The id of the column of cards that have no value in the grouping field. */
export const NONE = "__none";

/** The single-select fields of a project (the ones a board can group by). */
export const selectFields = (fields) => fields.filter((f) => f.type === "SINGLE_SELECT" && Array.isArray(f.options));

/** The default grouping field: "Status" when it is a single-select field, else the first single-select field, else null. */
export function defaultField(fields) {
  const s = selectFields(fields);
  return (s.find((f) => f.name.toLowerCase() === "status") ?? s[0] ?? null)?.id ?? null;
}

/** The columns for one field: one per option in the field's order, then "no value" (only when some card has none). */
export function columnsOf(field, items) {
  if (!field) return [];
  const cols = field.options.map((o) => ({ id: o.id, name: o.name, color: o.color, description: o.description, items: [] }));
  const byId = new Map(cols.map((c) => [c.id, c]));
  const none = { id: NONE, name: "", color: "GRAY", description: "", items: [] };
  for (const it of items) (byId.get(it.values[field.id]?.optionId) ?? none).items.push(it);
  return none.items.length ? [...cols, none] : cols;
}

/** Cards whose title, number, repo, labels or assignees contain every typed word, optionally limited to one assignee and one label. */
export function filterItems(items, { q = "", assignee = "", label = "" } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((it) => {
    if (assignee && !it.assignees.some((a) => a.login === assignee)) return false;
    if (label && !it.labels.some((l) => l.name === label)) return false;
    if (!words.length) return true;
    const hay = `${it.title} ${it.number ? `#${it.number}` : ""} ${it.repo ?? ""} ${it.labels.map((l) => l.name).join(" ")} ${it.assignees.map((a) => a.login).join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** The items with one card's value in `field` set to `option` (a new array; the others are shared). */
export function withValue(items, itemId, field, optionId) {
  const o = field.options.find((x) => x.id === optionId);
  if (!o) return items;
  return items.map((it) => (it.id === itemId ? { ...it, values: { ...it.values, [field.id]: { kind: "select", text: o.name, optionId: o.id } } } : it));
}

/** The people and labels that appear on the cards, for the filter pickers. */
export function facets(items) {
  const people = new Set();
  const labels = new Set();
  for (const it of items) { for (const a of it.assignees) people.add(a.login); for (const l of it.labels) labels.add(l.name); }
  return { people: [...people].sort(), labels: [...labels].sort() };
}
