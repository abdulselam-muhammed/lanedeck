// LD Code's editor themes: VS Code's Dark+ and Light+ colours for CodeMirror (the chrome and the syntax), picked by the app's theme.
// Only the editor chunk imports this file.
import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

type Pal = {
  bg: string; fg: string; gutter: string; gutterActive: string; line: string; sel: string; selMatch: string; cursor: string; panel: string; border: string;
  kw: string; ctl: string; str: string; num: string; com: string; fn: string; type: string; vari: string; prop: string; re: string; tag: string; attr: string; head: string; link: string; inv: string; meta: string; bracket: string;
};
const DARK: Pal = {
  bg: "#1e1e1e", fg: "#d4d4d4", gutter: "#858585", gutterActive: "#c6c6c6", line: "#2a2d2e", sel: "#264f78", selMatch: "#3a3d41", cursor: "#aeafad", panel: "#252526", border: "#3c3c3c",
  kw: "#569cd6", ctl: "#c586c0", str: "#ce9178", num: "#b5cea8", com: "#6a9955", fn: "#dcdcaa", type: "#4ec9b0", vari: "#9cdcfe", prop: "#9cdcfe", re: "#d16969", tag: "#569cd6", attr: "#9cdcfe", head: "#569cd6", link: "#3794ff", inv: "#f44747", meta: "#9b9b9b", bracket: "#ffd700",
};
const LIGHT: Pal = {
  bg: "#ffffff", fg: "#1f1f1f", gutter: "#6e7681", gutterActive: "#171184", line: "#f3f6fb", sel: "#add6ff", selMatch: "#e5ebf1", cursor: "#000000", panel: "#f3f3f3", border: "#e5e5e5",
  kw: "#0000ff", ctl: "#af00db", str: "#a31515", num: "#098658", com: "#008000", fn: "#795e26", type: "#267f99", vari: "#001080", prop: "#001080", re: "#811f3f", tag: "#800000", attr: "#e50000", head: "#0451a5", link: "#0000ee", inv: "#cd3131", meta: "#616161", bracket: "#0431fa",
};

function build(p: Pal, dark: boolean): Extension {
  const chrome = EditorView.theme(
    {
      "&": { color: p.fg, backgroundColor: p.bg, height: "100%", fontSize: "13px" },
      ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "19px" },
      ".cm-content": { caretColor: p.cursor },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: p.cursor, borderLeftWidth: "2px" },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: p.sel },
      ".cm-activeLine": { backgroundColor: p.line },
      ".cm-selectionMatch": { backgroundColor: p.selMatch },
      ".cm-searchMatch": { backgroundColor: dark ? "#623315" : "#f8c9ab", outline: `1px solid ${dark ? "#a0522d" : "#e9a37b"}` },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: dark ? "#9e6a03" : "#f5d46b" },
      "&.cm-focused .cm-matchingBracket": { backgroundColor: "transparent", outline: `1px solid ${dark ? "#888" : "#b9b9b9"}` },
      ".cm-gutters": { backgroundColor: p.bg, color: p.gutter, border: "none" },
      ".cm-activeLineGutter": { backgroundColor: "transparent", color: p.gutterActive },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 16px", minWidth: "40px" },
      ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", cursor: "pointer", color: p.gutter },
      ".cm-foldPlaceholder": { backgroundColor: p.selMatch, border: "none", color: p.fg, padding: "0 6px" },
      ".cm-panels": { backgroundColor: p.panel, color: p.fg, borderColor: p.border },
      ".cm-panels.cm-panels-top": { borderBottom: `1px solid ${p.border}` },
      ".cm-panel.cm-search": { padding: "6px 8px", fontFamily: "inherit", fontSize: "12px" },
      ".cm-panel.cm-search input, .cm-panel.cm-search button": { fontSize: "12px", borderRadius: "4px" },
      ".cm-panel.cm-search input[type=text], .cm-panel.cm-search .cm-textfield": { backgroundColor: dark ? "#3c3c3c" : "#ffffff", color: p.fg, border: `1px solid ${dark ? "#3c3c3c" : "#cecece"}`, padding: "2px 6px" },
      ".cm-panel.cm-search button": { backgroundColor: dark ? "#3a3d41" : "#e4e4e4", color: p.fg, border: "none", padding: "2px 8px", backgroundImage: "none" },
      ".cm-panel.cm-search label": { fontSize: "12px" },
      ".cm-tooltip": { backgroundColor: p.panel, color: p.fg, border: `1px solid ${p.border}` },
      ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: dark ? "#04395e" : "#0060c0", color: "#fff" },
      ".cm-minimap-gutter": { borderLeft: `1px solid ${p.border}` },
      ".cm-minimap-overlay-container .cm-minimap-overlay": { background: dark ? "rgba(121,121,121,.25)" : "rgba(100,100,100,.18)" },
    },
    { dark },
  );
  const syntax = HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.definitionKeyword, t.operatorKeyword], color: p.kw },
    { tag: [t.controlKeyword, t.moduleKeyword], color: p.ctl },
    { tag: [t.bool, t.null, t.atom, t.self], color: p.kw },
    { tag: [t.string, t.special(t.string), t.character, t.docString], color: p.str },
    { tag: [t.number, t.integer, t.float, t.unit], color: p.num },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: p.com },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: p.fn },
    { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: p.type },
    { tag: [t.variableName, t.definition(t.variableName), t.labelName], color: p.vari },
    { tag: [t.propertyName, t.definition(t.propertyName)], color: p.prop },
    { tag: [t.constant(t.variableName), t.standard(t.variableName)], color: dark ? "#4fc1ff" : "#0070c1" },
    { tag: [t.regexp, t.escape], color: p.re },
    { tag: [t.tagName, t.angleBracket], color: p.tag },
    { tag: [t.attributeName], color: p.attr },
    { tag: [t.attributeValue], color: p.str },
    { tag: [t.heading, t.heading1, t.heading2, t.heading3], color: p.head, fontWeight: "bold" },
    { tag: [t.strong], fontWeight: "bold" },
    { tag: [t.emphasis], fontStyle: "italic" },
    { tag: [t.strikethrough], textDecoration: "line-through" },
    { tag: [t.link, t.url], color: p.link, textDecoration: "underline" },
    { tag: [t.meta, t.processingInstruction, t.annotation], color: p.meta },
    { tag: [t.invalid], color: p.inv },
    { tag: [t.inserted], color: dark ? "#b5cea8" : "#098658" },
    { tag: [t.deleted], color: dark ? "#ce9178" : "#a31515" },
    { tag: [t.changed], color: p.kw },
    { tag: [t.operator, t.punctuation, t.separator], color: p.fg },
  ]);
  return [chrome, syntaxHighlighting(syntax)];
}

export const vscodeDark = build(DARK, true);
export const vscodeLight = build(LIGHT, false);
