// Why the Branch page could not read the default branch's tip (#106): the GitHub answer is told apart, so the page says what is wrong.
//   budget            the shared hourly GitHub budget is used up
//   no-remote-branch  the repo answers but the branch is not on it (a wrong or never pushed default branch)
//   unreachable       anything else (offline, no gh, not logged in, no access to the repo)
import { ts } from "./i18n/server.mjs";

/**
 * @param {{ denied?: boolean, notFound?: boolean }} tip   the failed ghGet of repos/<repo>/commits/<branch>
 * @param {{ branch: string, repo: string, repoExists: () => Promise<boolean> }} o   repoExists reads repos/<repo> (only asked after a 404)
 * @returns {Promise<{ error: string, errorKind: "budget" | "no-remote-branch" | "unreachable" }>}
 */
export async function tipFailure(tip, { branch, repo, repoExists }) {
  if (tip.denied) return { error: ts("inbox.branch.budgetUsed"), errorKind: "budget" };
  if (tip.notFound && (await repoExists())) return { error: ts("inbox.branch.noRemoteBranch", { branch, repo }), errorKind: "no-remote-branch" };
  return { error: ts("inbox.branch.ghUnreachable"), errorKind: "unreachable" };
}
