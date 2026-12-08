// Checklist helpers (pure + one guarded file edit): audit items from the vault, todos from a dropped note,
// and the ONLY permitted edit of a manual note: `- [ ]` -> `- [x]` on a line that is still unchanged.
import fsp from 'node:fs/promises';
import type { VaultArea } from '../../shared/types';
import type { VaultIndex } from './indexer';
import { canvasToMarkdown, extractCheckboxes, parseCanvas, parseFrontmatter, type Checkbox } from './markdown';

export const MAX_NOTE_FILE_BYTES = 1024 * 1024;

export interface ChecklistItem {
  path: string;
  title: string;
  text: string;
}

function looksLikeChecklist(n: { title: string; path: string; tags: string[] }): boolean {
  const hay = `${n.title} ${n.path} ${n.tags.join(' ')}`.toLowerCase();
  return /checklist|pre-?flight|collaudo/.test(hay);
}

/** Up to `max` unchecked `- [ ]` items from checklist notes of the given areas (UI areas first when `web` is present). */
export function extractChecklistItems(index: VaultIndex, areas: readonly VaultArea[], max = 12): ChecklistItem[] {
  const out: ChecklistItem[] = [];
  const order = [...areas];
  for (const area of order) {
    const notes = index
      .filterNotes((n) => n.area === area && !n.path.startsWith('_cuckCoDe/') && looksLikeChecklist(n))
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const n of notes) {
      for (const c of n.checkboxes) {
        if (c.checked) continue;
        out.push({ path: n.path, title: n.title, text: c.text.replace(/\s+/g, ' ').slice(0, 220) });
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

export interface NoteTodo {
  text: string;
  /** 1-based line within the .md file (0 for canvas nodes). */
  line: number;
  /** exact source line (md) / exact item text (canvas) used to verify the line is unchanged before ticking */
  raw: string;
  checked: boolean;
}

export interface NoteContent {
  kind: 'md' | 'canvas';
  /** Markdown text (frontmatter stripped; canvas flattened). */
  markdown: string;
  title: string | null;
  todos: NoteTodo[];
}

/** Content + checklist of a dropped .md / .canvas file's raw text. */
export function readNoteContent(raw: string, kind: 'md' | 'canvas', fallbackTitle: string): NoteContent {
  if (kind === 'canvas') {
    const c = parseCanvas(raw);
    const md = canvasToMarkdown(c);
    const todos = extractCheckboxes(md).map((b) => ({ text: b.text, line: 0, raw: b.raw, checked: b.checked }));
    return { kind, markdown: md, title: fallbackTitle, todos };
  }
  const fm = parseFrontmatter(raw);
  const h1 = /^#\s+(.+)$/m.exec(fm.body)?.[1]?.trim();
  const fmTitle = typeof fm.data.title === 'string' ? fm.data.title.trim() : '';
  const todos = extractCheckboxes(fm.body, fm.bodyStartLine).map((b: Checkbox) => ({ text: b.text, line: b.line, raw: b.raw, checked: b.checked }));
  return { kind, markdown: fm.body.trim(), title: fmTitle || h1 || fallbackTitle, todos };
}

/** Replaces only the checkbox characters of line `line` (1-based) when it still equals `expectedRaw`. null = unchanged / skipped. */
export function tickCheckboxInText(content: string, line: number, expectedRaw: string): string | null {
  const lines = content.split('\n');
  const idx = line - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const cur = lines[idx].replace(/\r$/, '');
  if (cur !== expectedRaw) return null;
  const ticked = cur.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[ \]/, '$1[x]');
  if (ticked === cur) return null;
  lines[idx] = lines[idx].endsWith('\r') ? `${ticked}\r` : ticked;
  return lines.join('\n');
}

/** Canvas: finds the (single) occurrence of the JSON-escaped item line and ticks its checkbox in the raw text. */
export function tickCheckboxInCanvas(rawJson: string, expectedRaw: string): string | null {
  const m = /^(\s*(?:[-*+]|\d+[.)])\s+)\[ \](\s+.*)$/.exec(expectedRaw);
  if (!m) return null;
  const escape = (s: string) => JSON.stringify(s).slice(1, -1);
  const needle = escape(expectedRaw);
  const first = rawJson.indexOf(needle);
  if (first < 0 || rawJson.indexOf(needle, first + 1) >= 0) return null; // missing or ambiguous
  const replacement = escape(`${m[1]}[x]${m[2]}`);
  return rawJson.slice(0, first) + replacement + rawJson.slice(first + needle.length);
}

/** Ticks one item in a note file on disk. Returns true when the file was changed. Never touches anything but the checkbox. */
export async function tickInFile(absPath: string, kind: 'md' | 'canvas', todo: Pick<NoteTodo, 'line' | 'raw'>): Promise<boolean> {
  const st = await fsp.stat(absPath).catch(() => null);
  if (!st?.isFile() || st.size > MAX_NOTE_FILE_BYTES) return false;
  const raw = await fsp.readFile(absPath, 'utf8');
  const next = kind === 'canvas' ? tickCheckboxInCanvas(raw, todo.raw) : tickCheckboxInText(raw, todo.line, todo.raw);
  if (next === null || next === raw) return false;
  await fsp.writeFile(absPath, next, 'utf8');
  return true;
}
