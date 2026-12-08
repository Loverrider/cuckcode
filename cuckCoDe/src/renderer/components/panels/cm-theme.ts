// CodeMirror light/dark themes built on the design tokens (CSS variables) + a syntax palette
// verified for >= 4.5:1 on --bg-surface. No purple/indigo hues.
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const frame = {
  '&': { height: '100%', color: 'var(--text-primary)', backgroundColor: 'var(--bg-surface)', fontSize: 'var(--fs-mono)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--accent-fill)', padding: '6px 0' },
  '.cm-line': { padding: '0 10px 0 6px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text-primary)' },
  '.cm-gutters': { backgroundColor: 'var(--bg-surface)', color: 'var(--text-secondary)', border: 'none', borderRight: '1px solid var(--separator)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 10px', minWidth: '34px', fontSize: 'var(--fs-caption)' },
  '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)', color: 'var(--text-primary)' },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--bg-selected)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--diff-hunk-bg)' },
  '&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--bg-active)', outline: '1px solid var(--border-strong)' },
  '.cm-searchMatch': { backgroundColor: 'var(--diff-add-bg)', outline: '1px solid var(--green-fill)' },
  '.cm-panels': { backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)', borderTop: '1px solid var(--separator)' },
  '.cm-panels input, .cm-panels button': { fontFamily: 'var(--font-ui)', fontSize: 'var(--fs-small)' },
  '.cm-panels input[type=text]': { backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-strong)', borderRadius: 'var(--r-sm)', color: 'var(--text-primary)' },
  '.cm-panels button': { backgroundColor: 'var(--bg-inset)', backgroundImage: 'none', border: '1px solid var(--border-strong)', borderRadius: 'var(--r-sm)', color: 'var(--text-primary)' },
};

function palette(c: {
  keyword: string;
  string: string;
  number: string;
  comment: string;
  fn: string;
  type: string;
  prop: string;
  op: string;
}) {
  return HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.tagName], color: c.keyword },
    { tag: [t.string, t.regexp, t.special(t.string)], color: c.string },
    { tag: [t.number, t.bool, t.null, t.atom], color: c.number },
    { tag: [t.comment, t.lineComment, t.blockComment], color: c.comment, fontStyle: 'italic' },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: c.fn },
    { tag: [t.typeName, t.className, t.namespace], color: c.type },
    { tag: [t.propertyName, t.attributeName, t.labelName], color: c.prop },
    { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: c.op },
    { tag: t.heading, fontWeight: '600' },
    { tag: t.strong, fontWeight: '600' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: [t.link, t.url], color: c.number, textDecoration: 'underline' },
    { tag: t.invalid, color: c.keyword },
  ]);
}

const light = palette({ keyword: '#b4234f', string: '#a84300', number: '#0a62b8', comment: '#636366', fn: '#0f766e', type: '#8a6100', prop: '#1f5fa8', op: '#48484a' });
const dark = palette({ keyword: '#ff7b9c', string: '#f0a35e', number: '#66b3ff', comment: '#98989d', fn: '#4fd1b8', type: '#e6c068', prop: '#8ec5ff', op: '#c7c7cc' });

export function editorTheme(isDark: boolean): Extension {
  return [EditorView.theme(frame, { dark: isDark }), syntaxHighlighting(isDark ? dark : light)];
}
