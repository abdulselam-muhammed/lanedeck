export type CliChipTone = "ok" | "error" | "idle";
export function cliChip(auth: { state?: string } | null | undefined): { tone: CliChipTone; label: string; title: string };
