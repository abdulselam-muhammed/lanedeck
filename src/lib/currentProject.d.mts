export function projectIdOfPath(path: string | null | undefined): string;
export function pickCurrent(inPath: string, stored: string, projects: { id: string }[], fallback: string): string;
export function switchHref(pathname: string | null | undefined, target: { id: string; hasGlossary?: boolean }): string;
