// Which project is "current" and where the project switcher goes. Pure, so it is unit-tested (tests/current-project.test.mjs).
// The URL wins on a project page (/p/<id>/...); on a machine page the last project used (stored) stays current.

/** The project in a path (`/p/<id>/...`), or "" on a machine page. */
export const projectIdOfPath = (path) => /^\/p\/([\w-]+)(?:\/|$)/.exec(path || "")?.[1] ?? "";

/** The current project id: the one in the URL, else the stored one, else the config's default; only ids that are configured count. */
export function pickCurrent(inPath, stored, projects, fallback) {
  const known = (id) => !!id && projects.some((p) => p.id === id);
  return known(inPath) ? inPath : known(stored) ? stored : fallback;
}

/** Sections every project has, and the ones that need a project feature (glossary needs a glossary file). */
const SECTIONS = ["questions", "inbox", "mine", "flow", "files", "prs", "git", "issues", "branch", "telegram", "glossary"];

/** Where the switcher sends you for project `target`: the same section as `pathname` when it exists for that project, else its root. */
export function switchHref(pathname, target) {
  const sec = /^\/p\/[\w-]+\/([\w-]+)/.exec(pathname || "")?.[1] ?? "";
  const ok = SECTIONS.includes(sec) && (sec !== "glossary" || !!target.hasGlossary);
  return `/p/${target.id}${ok ? "/" + sec : ""}`;
}
