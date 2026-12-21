"use client";
// LD Code's editor: one CodeMirror 6 view for every open tab, each tab keeping its own EditorState (text, undo history, selection,
// folds), so switching tabs is instant and loses nothing. Loaded only on /code, through next/dynamic (ssr: false): CodeMirror and
// the minimap are in this chunk, each language's parser in its own chunk fetched the first time a file of that kind opens
// (@codemirror/language-data). Read-only is a state flag (the cursor, selection and search still work); the page decides when
// it is lifted. Always left to right, whatever the page direction.
import { useEffect, useMemo, useRef } from "react";
import { Compartment, EditorState, Text, type Extension, type StateEffect } from "@codemirror/state";
import {
  EditorView, crosshairCursor, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { showMinimap } from "@replit/codemirror-minimap";
import { vscodeDark, vscodeLight } from "./cmTheme";

export type EditorApi = {
  /** The current text of an open tab (null when it is not open here). */
  text(path: string): string | null;
  /** The tab's text was written to disk: it is the new "clean" text (the undo history stays). */
  markSaved(path: string, text: string): void;
  focus(): void;
  find(): void;
  /** Put the cursor on a line (1-based) of a tab, now or as soon as that tab is shown. */
  goto(path: string, line: number): void;
};
export type Cursor = { line: number; col: number; sel: number; lines: number };
type Props = {
  /** The tab to show; a new `version` of the same path replaces its text (a reload from disk). */
  doc: { path: string; text: string; version: number } | null;
  open: string[];
  readOnly: boolean;
  dark: boolean;
  minimap: boolean;
  onReady: (api: EditorApi) => void;
  onDirty: (path: string, dirty: boolean) => void;
  onCursor: (c: Cursor) => void;
  onLang: (name: string | null) => void;
};
type Tab = { state: EditorState; version: number; base: Text; lang: string | null };

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const minimap = showMinimap.compute(["doc"], () => ({ create: () => ({ dom: document.createElement("div") }), displayText: "blocks" as const, showOverlay: "always" as const }));
/** A phone or tablet: a read-only editor is not contenteditable there, so a tap does not raise the keyboard. */
const coarse = () => typeof window !== "undefined" && matchMedia("(pointer: coarse)").matches;

export default function CodeEditor(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const tabs = useRef(new Map<string, Tab>());
  const cur = useRef<string | null>(null);
  const reported = useRef(new Map<string, boolean>());
  const pendingLine = useRef<{ path: string; line: number } | null>(null);
  const p = useRef(props);
  p.current = props;
  const comp = useMemo(() => ({ lang: new Compartment(), theme: new Compartment(), ro: new Compartment(), mini: new Compartment() }), []);

  const roExt = (ro: boolean): Extension => [EditorState.readOnly.of(ro), EditorView.editable.of(!ro || !coarse())];
  const live = (): StateEffect<unknown>[] => [comp.theme.reconfigure(p.current.dark ? vscodeDark : vscodeLight), comp.ro.reconfigure(roExt(p.current.readOnly)), comp.mini.reconfigure(p.current.minimap ? minimap : [])];

  const report = (path: string, state: EditorState) => {
    const t = tabs.current.get(path);
    if (!t) return;
    const dirty = !state.doc.eq(t.base);
    if (reported.current.get(path) !== dirty) {
      reported.current.set(path, dirty);
      p.current.onDirty(path, dirty);
    }
  };
  const cursor = (state: EditorState) => {
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    const sel = state.selection.ranges.reduce((n, r) => n + (r.to - r.from), 0);
    p.current.onCursor({ line: line.number, col: head - line.from + 1, sel, lines: state.doc.lines });
  };
  const applyLine = (v: EditorView, line: number) => {
    const l = v.state.doc.line(Math.max(1, Math.min(v.state.doc.lines, Math.trunc(line) || 1)));
    v.dispatch({ selection: { anchor: l.from, head: l.to }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
  };

  const extensions = (lang: Extension): Extension => [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
    comp.lang.of(lang),
    comp.theme.of(p.current.dark ? vscodeDark : vscodeLight),
    comp.ro.of(roExt(p.current.readOnly)),
    comp.mini.of(p.current.minimap ? minimap : []),
    EditorView.contentAttributes.of({ dir: "ltr", spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && cur.current) report(cur.current, u.state);
      if (u.docChanged || u.selectionSet) cursor(u.state);
    }),
  ];

  /** Show a tab's state in the view (the one shown before keeps its state in the map). */
  const show = (path: string) => {
    const v = view.current;
    const t = tabs.current.get(path);
    if (!v || !t) return;
    if (cur.current && cur.current !== path && tabs.current.has(cur.current)) tabs.current.get(cur.current)!.state = v.state;
    cur.current = path;
    v.setState(t.state);
    v.dispatch({ effects: live() });
    p.current.onLang(t.lang);
    report(path, v.state);
    cursor(v.state);
    if (pendingLine.current?.path === path) {
      applyLine(v, pendingLine.current.line);
      pendingLine.current = null;
    }
  };

  // the one view, made once
  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({ parent: host.current, state: EditorState.create({ doc: "", extensions: extensions([]) }) });
    view.current = v;
    p.current.onReady({
      text: (path) => (path === cur.current ? v.state.doc.toString() : tabs.current.get(path)?.state.doc.toString() ?? null),
      markSaved: (path, text) => {
        const t = tabs.current.get(path);
        if (!t) return;
        t.base = Text.of(text.split("\n"));
        report(path, path === cur.current ? v.state : t.state);
      },
      focus: () => v.focus(),
      find: () => { v.focus(); openSearchPanel(v); },
      goto: (path, line) => {
        if (path === cur.current) { applyLine(v, line); v.focus(); } else pendingLine.current = { path, line };
      },
    });
    return () => { v.destroy(); view.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- made once; the live props are read through `p`
  }, []);

  // the tab to show: a known one at once; a new one (or a new version) after its language is loaded
  const docPath = props.doc?.path ?? null;
  const docVersion = props.doc?.version ?? 0;
  useEffect(() => {
    const d = p.current.doc;
    const v = view.current;
    if (!v) return;
    if (!d) {
      if (cur.current && tabs.current.has(cur.current)) tabs.current.get(cur.current)!.state = v.state;
      cur.current = null;
      return;
    }
    const have = tabs.current.get(d.path);
    if (have && have.version === d.version) return show(d.path);
    let dead = false;
    const desc = LanguageDescription.matchFilename(languages, baseName(d.path));
    (desc ? desc.load().catch(() => null) : Promise.resolve(null)).then((support) => {
      if (dead) return;
      const state = EditorState.create({ doc: d.text, extensions: extensions(support ?? []) });
      tabs.current.set(d.path, { state, version: d.version, base: state.doc, lang: desc?.name ?? null });
      reported.current.delete(d.path);
      if (cur.current === d.path) cur.current = null; // a reload: the old state is not kept
      show(d.path);
    });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the tab and its version
  }, [docPath, docVersion]);

  // closed tabs forget their state
  const openKey = props.open.join("\0");
  useEffect(() => {
    const keep = new Set(openKey ? openKey.split("\0") : []);
    for (const k of [...tabs.current.keys()]) if (!keep.has(k)) { tabs.current.delete(k); reported.current.delete(k); }
  }, [openKey]);

  // theme, read-only and minimap follow the page
  useEffect(() => {
    view.current?.dispatch({ effects: live() });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `live` reads the same props
  }, [props.dark, props.readOnly, props.minimap]);

  return <div ref={host} dir="ltr" className={`ldc-editor h-full min-h-0 w-full ${props.doc ? "" : "hidden"}`} />;
}
