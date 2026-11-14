/**
 * CodeMirror theme locked to Keel's terminal palette.
 *
 * Every colour is a `--keel-*` token rather than a copy of its hex, so the
 * editor, a diff and a terminal cannot drift apart: change the palette in
 * `index.css` and all three follow.
 */

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const COMMENT = "var(--keel-ansi-bright-black)";
const KEYWORD = "var(--keel-ansi-magenta)";
const STRING = "var(--keel-ansi-green)";
const LITERAL = "var(--keel-ansi-yellow)";
const FUNCTION = "var(--keel-ansi-blue)";
const TYPE = "var(--keel-ansi-cyan)";

/**
 * Syntax colours, shared with the diff view so code reads the same in both.
 * Comments are the terminal's bright-black: the grey CLIs use for the same
 * kind of aside, and one that clears 4.5:1 on the slab and on the active line.
 */
export const SYNTAX_STYLES = [
  { tag: t.comment, color: COMMENT },
  { tag: t.lineComment, color: COMMENT },
  { tag: t.blockComment, color: COMMENT },
  { tag: t.docComment, color: COMMENT },
  { tag: t.keyword, color: KEYWORD },
  { tag: t.controlKeyword, color: KEYWORD },
  { tag: t.moduleKeyword, color: KEYWORD },
  { tag: t.operatorKeyword, color: KEYWORD },
  { tag: t.definitionKeyword, color: KEYWORD },
  { tag: t.string, color: STRING },
  { tag: t.special(t.string), color: STRING },
  { tag: t.number, color: LITERAL },
  { tag: t.bool, color: LITERAL },
  { tag: t.null, color: LITERAL },
  { tag: t.function(t.variableName), color: FUNCTION },
  { tag: t.function(t.propertyName), color: FUNCTION },
  { tag: t.definition(t.variableName), color: FUNCTION },
  { tag: t.typeName, color: TYPE },
  { tag: t.className, color: TYPE },
  { tag: t.namespace, color: TYPE },
  { tag: t.propertyName, color: "var(--keel-ansi-white)" },
  { tag: t.variableName, color: "var(--keel-term-fg)" },
  { tag: t.punctuation, color: "var(--keel-text-dim)" },
  { tag: t.operator, color: "var(--keel-text-dim)" },
  { tag: t.tagName, color: FUNCTION },
  { tag: t.attributeName, color: LITERAL },
  { tag: t.heading, color: FUNCTION, fontWeight: "600" },
  { tag: t.link, color: FUNCTION },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.invalid, color: "var(--keel-ansi-red)" },
];

const highlight = HighlightStyle.define(SYNTAX_STYLES);

const chrome = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "transparent",
      color: "var(--keel-term-fg)",
    },
    ".cm-scroller": {
      fontFamily: "var(--keel-font-mono)",
      // The preferences' editor size, set on the body (`state/settings.ts`).
      fontSize: "var(--keel-editor-size, 13px)",
      lineHeight: "1.55",
    },
    ".cm-content": {
      caretColor: "var(--keel-term-cursor)",
      padding: "8px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--keel-term-cursor)",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "var(--keel-term-selection)",
      },
    // No ground of its own: the gutter travels with the code (see
    // `gutters({ fixed: false })`), so nothing ever passes behind it.
    ".cm-gutters": {
      backgroundColor: "transparent",
      border: "none",
      color: "var(--keel-text-faint)",
    },
    // The change gutter's 8px column makes up the rest of the gap to the code.
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 8px 0 14px",
      minWidth: "48px",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.03)",
    },
    // The active line is marked in the gutter by a brighter number, not by a
    // band: the highlight behind the code stops where the code does.
    ".cm-activeLineGutter": {
      backgroundColor: "transparent",
      color: "var(--keel-text-dim)",
    },
    // The search panel, restyled from CodeMirror's light-grey form controls.
    ".cm-panels": {
      backgroundColor: "var(--keel-chrome)",
      color: "var(--keel-text)",
    },
    ".cm-panels.cm-panels-bottom": {
      borderTop: "1px solid var(--keel-term-border)",
    },
    ".cm-panel.cm-search": {
      padding: "8px 10px",
      fontFamily: "var(--font-sans)",
      fontSize: "var(--keel-type-body)",
    },
    ".cm-panel.cm-search label": {
      color: "var(--keel-text-dim)",
      fontSize: "var(--keel-type-body)",
    },
    ".cm-textfield": {
      backgroundColor: "var(--keel-veil-1)",
      border: "1px solid var(--keel-line-strong)",
      borderRadius: "var(--keel-r-chip)",
      color: "var(--keel-text)",
      fontSize: "var(--keel-type-body)",
      padding: "3px 7px",
      outline: "none",
    },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--keel-veil-2)",
      border: "none",
      borderRadius: "var(--keel-r-chip)",
      color: "var(--keel-text)",
      fontSize: "var(--keel-type-body)",
      padding: "4px 9px",
    },
    ".cm-panel.cm-search [name=close]": {
      color: "var(--keel-text-dim)",
      fontSize: "16px",
    },
    ".cm-searchMatch": {
      backgroundColor: "color-mix(in srgb, var(--keel-ansi-yellow) 28%, transparent)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "color-mix(in srgb, var(--keel-ansi-yellow) 50%, transparent)",
    },
    ".cm-foldPlaceholder": {
      background: "transparent",
      border: "none",
      color: COMMENT,
    },
  },
  { dark: true },
);

export const keelEditorTheme: Extension = [
  chrome,
  syntaxHighlighting(highlight),
];
