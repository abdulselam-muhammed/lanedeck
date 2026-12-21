export type Step = {
  key: string; k: "user" | "text" | "tool" | "ask" | "plan" | "handback" | "result"; at: number | null;
  text?: string; id?: string; tool?: string; desc?: string; for?: string; err?: boolean;
  questions?: { q: string; header: string; options: string[] }[];
};
export type Item = Step & { state?: "run" | "ok" | "err"; answered?: boolean };
export type Block = { type: "tools"; key: string; items: Item[] } | { type: "one"; key: string; item: Item };
export function byKey(x: { key: string }, y: { key: string }): number;
export function mergeSteps(list: Step[], incoming: Step[]): Step[];
export function foldSteps(steps: Step[]): Item[];
export function groupItems(items: Item[]): Block[];
export function promptOf(items: Item[]): Item | null;
export function latestText(items: Item[]): Item | null;
export function openQuestions(items: Item[]): Item[];
export function handbackOf(items: Item[]): Item | null;
export function lastN(items: Item[], n: number): { shown: Item[]; hidden: number };
export type LogLine = { key: string; kind: "prompt" | "say" | "tool" | "ok" | "err" | "run" | "ask" | "plan" | "report"; mark: string; text: string };
export function logLines(items: Item[], labels?: { answered: string }): LogLine[];
