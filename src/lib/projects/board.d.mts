import type { Field, Item } from "./api";
export const NONE: string;
export type Column = { id: string; name: string; color: string; description: string; items: Item[] };
export function selectFields(fields: Field[]): Field[];
export function defaultField(fields: Field[]): string | null;
export function columnsOf(field: Field | null, items: Item[]): Column[];
export function filterItems(items: Item[], f?: { q?: string; assignee?: string; label?: string }): Item[];
export function withValue(items: Item[], itemId: string, field: Field, optionId: string): Item[];
export function facets(items: Item[]): { people: string[]; labels: string[] };
