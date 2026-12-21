"use client";
// The diff of the save and conflict dialogs: the file on disk against the editor's text, read-only, with syntax highlighting.
// Side by side (@codemirror/merge MergeView: disk on the left, yours on the right) or unified (one column, removed lines shown
// above the added ones); unchanged stretches are folded. Loaded with the editor chunk's packages, only when a dialog opens.
import { useEffect, useRef } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { vscodeDark, vscodeLight } from "./cmTheme";

type Props = { path: string; disk: string; mine: string; dark: boolean; unified: boolean };

export default function DiffView({ path, disk, mine, dark, unified }: Props) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let dead = false;
    let destroy = () => {};
    const desc = LanguageDescription.matchFilename(languages, path.slice(path.lastIndexOf("/") + 1));
    (desc ? desc.load().catch(() => null) : Promise.resolve(null)).then((lang) => {
      if (dead) return;
      const common: Extension = [lineNumbers(), EditorState.readOnly.of(true), EditorView.editable.of(false), dark ? vscodeDark : vscodeLight, lang ?? [], EditorView.contentAttributes.of({ dir: "ltr" })];
      const collapse = { margin: 3, minSize: 6 };
      if (unified) {
        const v = new EditorView({ parent: el, state: EditorState.create({ doc: mine, extensions: [common, unifiedMergeView({ original: disk, mergeControls: false, highlightChanges: true, gutter: true, collapseUnchanged: collapse })] }) });
        destroy = () => v.destroy();
      } else {
        const m = new MergeView({ parent: el, a: { doc: disk, extensions: common }, b: { doc: mine, extensions: common }, highlightChanges: true, gutter: true, collapseUnchanged: collapse });
        destroy = () => m.destroy();
      }
    });
    return () => { dead = true; destroy(); };
  }, [path, disk, mine, dark, unified]);
  return <div ref={host} dir="ltr" className="ldc-diff h-full min-h-0 overflow-auto" />;
}
