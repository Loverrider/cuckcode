// Lossless compaction (pure + guarded append): removed messages are archived verbatim to
// _cuckCoDe/Sessions/<date>-<project>.md and replaced in the context by a ~300-token index with vault_read pointers.
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { TodoItem } from '../../shared/types';
import type { ChatMessage } from '../agent/chat-types';
import { errorSignature } from './error-memory';
import { lineDiff } from './line-diff';
import { appendSessionArchive, countArchivedTurns, slugify, WRITE_DIR } from './vault-paths';
import { buildFrontmatter, dateStamp } from './writeback';

const MAX_FIELD_CHARS = 200_000;
const SUMMARY_PREFIX = '[RIEPILOGO DEL CONTESTO PRECEDENTE]';

export function fenceFor(text: string): string {
  let max = 2;
  for (const m of text.matchAll(/`+/g)) max = Math.max(max, m[0].length);
  return '`'.repeat(max + 1);
}

function fenced(text: string, lang = 'text'): string {
  const f = fenceFor(text);
  return `${f}${lang}\n${text.slice(0, MAX_FIELD_CHARS)}\n${f}`;
}

function quote(text: string): string {
  return text
    .slice(0, MAX_FIELD_CHARS)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/** Splits messages into turns: each real user message starts a new turn (summaries stay with the first one). */
export function groupTurns(messages: readonly ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = [];
  for (const m of messages) {
    const startsTurn = m.role === 'user' && !m.content.startsWith(SUMMARY_PREFIX);
    if (startsTurn || groups.length === 0) groups.push([m]);
    else groups[groups.length - 1].push(m);
  }
  return groups;
}

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toolDiffText(name: string, args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  let d;
  if (name === 'edit_file' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    d = lineDiff(args.old_string, args.new_string, 400);
  } else if (name === 'write_file' && typeof args.content === 'string') {
    d = lineDiff('', args.content, 400);
  } else return null;
  const lines = d.hunks.flatMap((h) => [h.header, ...h.lines.map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)]);
  return lines.length ? lines.join('\n') : null;
}

function isErrorOutput(text: string): boolean {
  const m = /ExitCode:\s*(\S+)/.exec(text);
  return !!m && m[1] !== '0';
}

function renderTurn(group: ChatMessage[], k: number): string {
  const out: string[] = [`### Turno ${k}`, ''];
  const calls = new Map<string, { name: string; args: string }>();
  for (const m of group) {
    if (m.role === 'user') {
      out.push('**Richiesta utente:**', quote(m.content), '');
    } else if (m.role === 'assistant') {
      if (m.content.trim()) out.push('**Risposta dell’assistente:**', quote(m.content), '');
      for (const tc of m.tool_calls ?? []) {
        calls.set(tc.id, { name: tc.function.name, args: tc.function.arguments });
        out.push(`**Tool call \`${tc.function.name}\`** — argomenti:`, fenced(tc.function.arguments, 'json'), '');
        const diff = toolDiffText(tc.function.name, parseArgs(tc.function.arguments));
        if (diff) out.push('Diff:', fenced(diff, 'diff'), '');
      }
    } else if (m.role === 'tool') {
      const call = m.tool_call_id ? calls.get(m.tool_call_id) : undefined;
      const label = `${call?.name ?? m.name ?? 'tool'}${isErrorOutput(m.content) ? ' (errore)' : ''}`;
      out.push(`**Output \`${label}\`:**`, fenced(m.content), '');
    } else {
      out.push('**Sistema:**', quote(m.content), '');
    }
  }
  return out.join('\n');
}

export interface ArchiveMeta {
  project: string;
  date: Date;
  compactionNo: number;
  goal: string | null;
  todos: readonly TodoItem[];
  files: readonly string[];
}

export interface ArchiveRender {
  markdown: string;
  turns: Array<{ k: number; request: string }>;
}

/** Markdown for one compaction (`## Compattazione N — HH:MM` + `### Turno k`), numbering turns from `firstTurn`. */
export function renderArchive(head: readonly ChatMessage[], meta: ArchiveMeta, firstTurn: number): ArchiveRender {
  const p = (n: number) => String(n).padStart(2, '0');
  const groups = groupTurns(head);
  const turns: ArchiveRender['turns'] = [];
  const parts = [`\n## Compattazione ${meta.compactionNo} — ${p(meta.date.getHours())}:${p(meta.date.getMinutes())}\n`];
  groups.forEach((g, i) => {
    const k = firstTurn + i;
    const first = g.find((m) => m.role === 'user');
    turns.push({ k, request: (first?.content ?? '(contesto precedente)').replace(/\s+/g, ' ').trim().slice(0, 70) });
    parts.push(renderTurn(g, k));
  });
  return { markdown: `${parts.join('\n')}\n`, turns };
}

export interface IndexInput {
  archivePath: string;
  compactionNo: number;
  turns: ArchiveRender['turns'];
  goal: string | null;
  todos: readonly TodoItem[];
  files: readonly string[];
  head: readonly ChatMessage[];
}

const clipTo = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** ~300-token replacement for the archived messages. */
export function buildIndexText(i: IndexInput): string {
  const lastErrors: string[] = [];
  for (let k = i.head.length - 1; k >= 0 && lastErrors.length < 3; k--) {
    const m = i.head[k];
    if (m.role === 'tool' && isErrorOutput(m.content)) {
      const sig = errorSignature(m.content);
      if (sig) lastErrors.push(clipTo(sig.text, 140));
    }
  }
  const pointers = i.turns.slice(-6).map(
    (t) => `- vault_read({path:"${i.archivePath}", heading:"Turno ${t.k}"}) — ${clipTo(t.request, 60)}`,
  );
  const lines = [
    `Contesto compattato: ${i.head.length} messaggi archiviati INTEGRALMENTE nel vault (nulla è andato perso).`,
    `Archivio: ${i.archivePath} (Compattazione ${i.compactionNo}, turni ${i.turns[0]?.k ?? '-'}–${i.turns[i.turns.length - 1]?.k ?? '-'}).`,
    i.goal ? `Obiettivo: ${clipTo(i.goal.replace(/\s+/g, ' '), 200)}` : '',
    i.todos.length ? `Checklist: ${i.todos.slice(0, 8).map((t) => `[${t.status === 'done' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${clipTo(t.title, 60)}`).join('; ')}` : '',
    i.files.length ? `File toccati: ${i.files.slice(0, 12).join(', ')}${i.files.length > 12 ? ` (+${i.files.length - 12})` : ''}` : '',
    lastErrors.length ? `Ultimi errori: ${lastErrors.join(' || ')}` : '',
    'Per ritrovare i dettagli (richieste, comandi, output, diff) leggi la sezione con il tool vault_read:',
    ...pointers,
  ];
  return lines.filter(Boolean).join('\n');
}

export function sessionFileName(project: string, date: Date): string {
  return `${dateStamp(date)}-${slugify(project, 40)}`;
}

export interface ArchiveResult {
  path: string;
  indexText: string;
}

/** Appends the compaction to the day's session archive and returns the index message text. */
export async function archiveCompaction(vaultRoot: string, head: readonly ChatMessage[], meta: ArchiveMeta): Promise<ArchiveResult> {
  const name = sessionFileName(meta.project, meta.date);
  const rel = `${WRITE_DIR}/Sessions/${name}.md`;
  const exists = await fsp.stat(path.join(path.resolve(vaultRoot), ...rel.split('/'))).then(() => true, () => false);
  const firstTurn = countArchivedTurns(vaultRoot, rel) + 1;
  const rendered = renderArchive(head, meta, firstTurn);
  const header = exists
    ? ''
    : `${buildFrontmatter([['type', 'session-archive'], ['project', meta.project], ['date', dateStamp(meta.date)]])}\n# Sessione ${dateStamp(meta.date)} — ${meta.project}\n`;
  const written = await appendSessionArchive(vaultRoot, name, header + rendered.markdown);
  return {
    path: written,
    indexText: buildIndexText({ archivePath: written, compactionNo: meta.compactionNo, turns: rendered.turns, goal: meta.goal, todos: meta.todos, files: meta.files, head }),
  };
}
