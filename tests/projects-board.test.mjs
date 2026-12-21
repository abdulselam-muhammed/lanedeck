// The board view's pure rules (src/lib/projects/board.mjs): the grouping field, the columns, the filter and the optimistic move.
import test from "node:test";
import assert from "node:assert/strict";
import { NONE, columnsOf, defaultField, facets, filterItems, selectFields, withValue } from "../src/lib/projects/board.mjs";

const opt = (id, name) => ({ id, name, color: "GRAY", description: "" });
const status = { id: "F_s", name: "Status", type: "SINGLE_SELECT", options: [opt("a", "Todo"), opt("b", "Doing"), opt("c", "Done")] };
const prio = { id: "F_p", name: "Priority", type: "SINGLE_SELECT", options: [opt("h", "High")] };
const fields = [{ id: "F_t", name: "Title", type: "TITLE" }, prio, status];
const it = (id, o = {}) => ({ id, type: "ISSUE", number: 1, title: id, state: "open", url: null, repo: "demo/app", assignees: [], labels: [], linked: [], values: {}, ...o });
const val = (optionId) => ({ F_s: { kind: "select", text: "x", optionId } });

test("the grouping field: Status when it exists, else the first single-select field, else none", () => {
  assert.equal(defaultField(fields), "F_s");
  assert.equal(defaultField([prio]), "F_p");
  assert.equal(defaultField([{ id: "x", name: "Note", type: "TEXT" }]), null);
  assert.deepEqual(selectFields(fields).map((f) => f.id), ["F_p", "F_s"]);
});

test("columns follow the option order; cards without a value go to a last 'no value' column that exists only when needed", () => {
  const items = [it("1", { values: val("b") }), it("2", { values: val("a") }), it("3", { values: val("a") })];
  const cols = columnsOf(status, items);
  assert.deepEqual(cols.map((c) => [c.name, c.items.length]), [["Todo", 2], ["Doing", 1], ["Done", 0]]);
  const withNone = columnsOf(status, [...items, it("4")]);
  assert.equal(withNone.at(-1).id, NONE);
  assert.equal(withNone.at(-1).items[0].id, "4");
  assert.deepEqual(columnsOf(null, items), []);
});

test("filter: every word must match the title, number, repo, labels or people; plus one assignee and one label", () => {
  const items = [
    it("1", { title: "Crash on save", number: 12, assignees: [{ login: "bob", avatar: null }], labels: [{ name: "bug", color: "ff0000" }] }),
    it("2", { title: "Docs", number: 13, repo: "demo/web", assignees: [{ login: "amy", avatar: null }] }),
  ];
  assert.deepEqual(filterItems(items, { q: "crash" }).map((i) => i.id), ["1"]);
  assert.deepEqual(filterItems(items, { q: "#13" }).map((i) => i.id), ["2"]);
  assert.deepEqual(filterItems(items, { q: "demo/web docs" }).map((i) => i.id), ["2"]);
  assert.deepEqual(filterItems(items, { q: "bug bob" }).map((i) => i.id), ["1"]);
  assert.deepEqual(filterItems(items, { assignee: "amy" }).map((i) => i.id), ["2"]);
  assert.deepEqual(filterItems(items, { label: "bug" }).map((i) => i.id), ["1"]);
  assert.deepEqual(filterItems(items, { q: "crash", assignee: "amy" }), []);
  assert.equal(filterItems(items).length, 2);
  assert.deepEqual(facets(items), { people: ["amy", "bob"], labels: ["bug"] });
});

test("the optimistic move changes only that card, and an unknown option changes nothing", () => {
  const items = [it("1", { values: val("a") }), it("2", { values: val("a") })];
  const moved = withValue(items, "1", status, "c");
  assert.equal(moved[0].values.F_s.optionId, "c");
  assert.equal(moved[0].values.F_s.text, "Done");
  assert.equal(moved[1], items[1]);
  assert.equal(items[0].values.F_s.optionId, "a", "the original is untouched, so a rollback can restore it");
  assert.equal(withValue(items, "1", status, "zzz"), items);
});
