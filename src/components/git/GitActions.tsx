"use client";
// The Git page's actions, page side: the panel's buttons (fetch, pull, push, stash, pop, new branch), the commit (and commit and push),
// stage / unstage (no dialog: each one undoes the other), the row menus (check out, create a branch or a tag here, copy the id, merge
// the PR, delete a branch) and the one confirmation dialog the others all go through.
// What is allowed comes from the server (GET /api/p/:p/git/actions, `blocked`); the server checks it again on every run.
import React, { useCallback, useEffect, useState } from "react";
import { useInbox } from "@/components/inbox/InboxContext";
import { useConfirm } from "@/components/ui/dialog/DialogProvider";
import { useT } from "@/context/ConfigContext";
import { ActionDialog, type ActionSpec } from "@/components/git/ActionDialog";
import { RowMenu, type MenuItem } from "@/components/git/RowMenu";
import type { PrInfo } from "@/components/git/GraphList";
import { ActionError, getGitState, runQuick, type ActionParams, type ActionResult, type GitState, type ToolbarAction } from "@/lib/git/actions";
import { shortRemote, type GitRef } from "@/lib/git/model";

/** The target of a row menu: a commit and the branch / tag refs drawn on its row. */
export type MenuTarget = { sha: string; refs: GitRef[]; x: number; y: number };

export function useGitActions(pid: string, { prs, onChanged }: { prs: Map<string, PrInfo>; onChanged: () => void }) {
  const t = useT();
  const { toast } = useInbox();
  const confirm = useConfirm();
  const [st, setSt] = useState<GitState | null>(null);
  const [spec, setSpec] = useState<ActionSpec | null>(null);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);

  const reload = useCallback(() => {
    getGitState(pid)
      .then(setSt)
      .catch(() => setSt(null));
  }, [pid]);
  useEffect(() => {
    reload();
  }, [reload]);

  const why = (code: string | null | undefined) => (code ? t(`git.act.why.${code}`) : null);
  const repoWhy = st ? why(st.blocked.branch) : null; // the repository-wide reason (branch creation has no reason of its own)
  const headAt = t("git.act.headAt");

  /** The confirmation of a toolbar action, with the current branch the user sees. */
  const toolbarSpec = (a: ToolbarAction): ActionSpec | null => {
    if (!st) return null;
    const branch = st.branch ?? "";
    const upstream = st.upstream?.name ?? `origin/${branch}`;
    switch (a) {
      case "fetch":
        return { params: { action: "fetch" }, title: t("git.act.title.fetch"), body: t("git.act.body.fetch"), icon: "cloud-download" };
      case "pull":
        return { params: { action: "pull", branch }, title: t("git.act.title.pull", { branch }), body: t("git.act.body.pull", { branch, upstream }), icon: "arrow-down-to-line" };
      case "push":
        return st.needsUpstream
          ? { params: { action: "push", branch, setUpstream: true }, title: t("git.act.title.pushNew", { branch }), body: t("git.act.body.pushNew", { branch }), icon: "arrow-up-from-line" }
          : { params: { action: "push", branch }, title: t("git.act.title.push", { branch }), body: t("git.act.body.push", { branch, upstream }), icon: "arrow-up-from-line" };
      case "stash":
        return { params: { action: "stash", branch }, title: t("git.act.title.stash"), body: t("git.act.body.stash"), fields: ["stashMessage"], icon: "archive" };
      case "pop":
        return { params: { action: "pop", branch }, title: t("git.act.title.pop"), body: t("git.act.body.pop", { top: st.stashTop ?? "stash@{0}" }), icon: "archive-restore" };
      case "branch":
        return { params: { action: "branch", from: "HEAD" }, title: t("git.act.title.branch"), body: t("git.act.body.branch", { at: headAt }), fields: ["name", "switch"], icon: "git-branch" };
    }
  };

  const done = (r: ActionResult) => {
    spec?.after?.(r);
    setSpec(null);
    const tail = r.output.split("\n").filter(Boolean).pop() ?? "";
    toast(r.message, tail.length > 120 ? tail.slice(0, 119) + "…" : tail, "done");
  };
  const changed = () => {
    reload();
    onChanged();
  };

  /** The items of a row's menu. */
  const itemsFor = (sha: string, refs: GitRef[]): MenuItem[] => {
    const out: MenuItem[] = [];
    const short = sha.slice(0, 7);
    const locals = refs.filter((r) => r.kind === "local").slice(0, 4);
    // a remote branch whose local twin is on the same row: checking out the local one is the action that makes sense
    const remotes = refs.filter((r) => r.kind === "remote" && !locals.some((l) => l.name === shortRemote(r.name))).slice(0, 3);
    const off = !!repoWhy;
    const prShown = new Set<number>();
    for (const r of locals) {
      out.push({
        label: t("git.act.menu.checkout", { name: r.name }),
        icon: "git-branch",
        off,
        why: r.name === st?.branch ? why("is-current") : null,
        onSelect: () => setSpec({ params: { action: "checkout", kind: "local", name: r.name }, title: t("git.act.title.checkout", { name: r.name }), body: t("git.act.body.checkout", { name: r.name }), icon: "git-branch" }),
      });
    }
    for (const r of remotes) {
      const local = shortRemote(r.name);
      out.push({
        label: t("git.act.menu.checkoutRemote", { name: r.name }),
        icon: "git-fork",
        off,
        onSelect: () => setSpec({ params: { action: "checkout", kind: "remote", name: r.name }, title: t("git.act.title.checkoutRemote", { name: r.name }), body: t("git.act.body.checkoutRemote", { name: r.name, local }), icon: "git-fork" }),
      });
    }
    for (const r of [...locals, ...remotes]) {
      const pr = prs.get(r.kind === "remote" ? shortRemote(r.name) : r.name);
      if (!pr || prShown.has(pr.number)) continue;
      prShown.add(pr.number);
      out.push({
        label: t("git.act.menu.mergePr", { n: pr.number }),
        icon: "git-merge",
        onSelect: () =>
          void confirm({ title: t("git.act.merge.title", { n: pr.number }), body: t("git.act.merge.body", { n: pr.number }), confirmLabel: t("git.act.merge.open", { n: pr.number }), icon: "git-pull-request" }).then((ok) => {
            if (ok) window.open(pr.url, "_blank", "noopener,noreferrer");
          }),
      });
    }
    if (out.length) out.push("sep");
    out.push(
      { label: t("git.act.menu.branchHere"), icon: "plus", off, onSelect: () => setSpec({ params: { action: "branch", from: sha }, title: t("git.act.title.branch"), body: t("git.act.body.branch", { at: short }), fields: ["name", "switch"], icon: "git-branch" }) },
      { label: t("git.act.menu.tagHere"), icon: "tag", off, onSelect: () => setSpec({ params: { action: "tag", sha }, title: t("git.act.title.tag"), body: t("git.act.body.tag", { at: short }), fields: ["tagName", "annotated"], icon: "tag" }) },
      {
        label: t("git.act.menu.copy"),
        icon: "copy",
        onSelect: () =>
          void navigator.clipboard
            ?.writeText(sha)
            .then(() => toast(t("git.act.copied"), sha, "done"))
            .catch(() => {}),
      },
    );
    if (locals.length) out.push("sep");
    for (const r of locals) {
      out.push({
        label: t("git.act.menu.delete", { name: r.name }),
        icon: "trash",
        danger: true,
        off,
        why: r.name === st?.branch ? why("is-current") : null,
        onSelect: () => setSpec({ params: { action: "delete", name: r.name }, title: t("git.act.title.delete", { name: r.name }), body: t("git.act.body.delete", { name: r.name }), icon: "trash", tone: "danger" }),
      });
    }
    return out;
  };

  /** Stage or unstage at once (no dialog); a refusal is told in a toast. */
  const quick = async (p: ActionParams) => {
    if (!st || quickBusy) return;
    setQuickBusy(true);
    try {
      await runQuick(pid, st.token, p);
    } catch (e) {
      const err = e instanceof ActionError ? e : new ActionError("failed", String(e));
      toast(err.message, err.detail.split("\n").filter(Boolean).pop() ?? "");
    } finally {
      setQuickBusy(false);
      changed();
    }
  };

  /** The confirmation of a commit (and push): the exact commands, the message, the staged file count. `after` runs on success. */
  const commit = (summary: string, description: string, push: boolean, after: () => void) => {
    if (!st) return;
    const branch = st.branch ?? "";
    const n = st.dirty.staged;
    const upstream = st.upstream?.name ?? `origin/${branch}`;
    setSpec({
      params: { action: push ? "commitPush" : "commit", branch, summary, description },
      title: t(push ? "git.act.title.commitPush" : "git.act.title.commit", { branch }),
      body: t(push ? "git.act.body.commitPush" : "git.act.body.commit", { n, branch, upstream }),
      message: description.trim() ? `${summary.trim()}\n\n${description.trim()}` : summary.trim(),
      icon: push ? "arrow-up-from-line" : "check",
      after,
    });
  };

  const layer = (
    <>
      {menu && <RowMenu x={menu.x} y={menu.y} label={t("git.act.menu.for", { sha: menu.sha.slice(0, 7) })} head={[menu.sha.slice(0, 7), ...menu.refs.slice(0, 2).map((r) => r.name)].join("  ")} note={repoWhy} items={itemsFor(menu.sha, menu.refs)} onClose={() => setMenu(null)} />}
      {spec && st && <ActionDialog key={JSON.stringify(spec.params)} pid={pid} token={st.token} spec={spec} onClose={() => setSpec(null)} onDone={done} onChanged={changed} />}
    </>
  );
  return { st, reload, layer, openMenu: setMenu, repoWhy, pick: (a: ToolbarAction) => setSpec(toolbarSpec(a)), quick, quickBusy, commit };
}
