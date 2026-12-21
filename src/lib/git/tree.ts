// Types of the files map's data (server/git/tree.mjs answers GET /api/p/:p/git/tree, server/git/docs.mjs adds the docs layer).
export type TreeNode = {
  id: string; // repo-relative path; "." is the project root
  kind: "dir" | "file";
  parent: string | null;
  files?: number; // folders: every tracked file below
  desc: string; // a folder's README blurb or the last commit subject
  title?: string; // a .md file's first heading (or first prose line); a folder's doc title
  doc?: string; // folders: the README / CLAUDE.md / AGENTS.md the reader opens
};
export type DocLink = { from: string; to: string };
/** `version`: the build; `stale`: a rebuild is under way (ask again soon); `docsPending`: the docs layer comes from `tree?docs=1` (server/git/treestore.mjs).
 *  As the page gets it (server/git/graph.mjs wireTree): the activity fields stay on the server; `desc` carries the subject. */
export type Tree = { nodes: TreeNode[]; links?: DocLink[]; truncated: boolean; version?: string; stale?: boolean; docsPending?: boolean };
/** GET /api/p/:p/git/tree?docs=1: the docs layer of one build. */
export type DocsLayer = { version: string; links: DocLink[]; titles: Record<string, string>; docs: Record<string, string> };

/** The tree with its docs layer: titles on docs and on folders with a doc, each folder's doc, the cross links. */
export function mergeDocs(t: Tree, d: DocsLayer): Tree {
  const nodes = t.nodes.map((n) => {
    const m: TreeNode = { ...n, title: undefined, doc: undefined };
    if (n.kind === "file" && d.titles[n.id]) m.title = d.titles[n.id];
    if (n.kind === "dir" && d.docs[n.id]) {
      m.doc = d.docs[n.id];
      if (d.titles[m.doc]) m.title = d.titles[m.doc];
    }
    return m;
  });
  return { ...t, nodes, links: d.links, docsPending: false };
}
export type PathCommit = { sha: string; at: number; author: string; subject: string };
export type DocFile = { path: string; text: string; truncated: boolean };

export const baseName = (id: string) => (id === "." ? "" : id.slice(id.lastIndexOf("/") + 1));
export const isDoc = (p: string) => /\.(md|markdown)$/i.test(p);
