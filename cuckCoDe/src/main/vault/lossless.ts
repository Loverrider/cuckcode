// Lossless compaction (pure + guarded append): removed messages are archived verbatim to
// _cuckCoDe/Sessions/<date>-<project>[-N].md; the context keeps only the deterministic state block with vault_read pointers.
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChatMessage } from '../agent/chat-types';
import { truncateMiddle } from '../agent/context';
import { GOAL_PLACEHOLDER, internalTurnLabel, isStateMessage } from '../agent/task-state';
import { lineDiff } from './line-diff';
import { appendSessionArchive, countArchivedTurns, slugify, WRITE_DIR } from './vault-paths';
import { buildFrontmatter, dateStamp } from './writeback';

const MAX_FIELD_CHARS = 200_000;
/** Reasoning of an archived assistant message is kept up to this many characters (head + tail). */
const REASONING_ARCHIVE_CHARS = 1500;
/** A session archive is continued in `<name>-2.md`, `-3.md`… before it grows past this (the indexer drops notes over 2 MB). */
export const ARCHIVE_ROTATE_BYTES = 1_500_000;
const GOAL_REDACT_MIN_CHARS = 30;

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

/** Splits messages into turns: each real user message starts a new turn (state blocks / old summaries are never turns). */
export function groupTurns(messages: readonly ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = [];
  for (const m of messages) {
    const startsTurn = m.role === 'user' && !isStateMessage(m);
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

function toolDiff(name: string, args: Record<string, unknown> | null): { text: string; truncated: boolean } | null {
  if (!args) return null;
  let d;
  if (name === 'edit_file' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    d = lineDiff(args.old_string, args.new_string, 400);
  } else if (name === 'write_file' && typeof args.content === 'string') {
    d = lineDiff('', args.content, 400);
  } else return null;
  const lines = d.hunks.flatMap((h) => [h.header, ...h.lines.map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)]);
  return lines.length ? { text: lines.join('\n'), truncated: d.truncated } : null;
}

function isErrorOutput(text: string): boolean {
  const m = /ExitCode:\s*(\S+)/.exec(text);
  return !!m && m[1] !== '0';
}

/** The goal text lives in the system prompt: archived prompts that repeat it keep a placeholder, so page 1 of a turn is its real content. */
function redactGoal(text: string, goal: string | null): string {
  const g = goal?.trim() ?? '';
  return g.length >= GOAL_REDACT_MIN_CHARS ? text.split(g).join(GOAL_PLACEHOLDER) : text;
}

/** write_file content is stored once: in the Diff when it is complete, in the arguments otherwise. */
function renderToolCall(name: string, rawArgs: string): string[] {
  const args = parseArgs(rawArgs);
  const diff = toolDiff(name, args);
  const whole = name === 'write_file' && diff && !diff.truncated && args;
  const shownArgs = whole ? JSON.stringify({ ...args, content: '[contenuto integrale nel Diff qui sotto]' }) : rawArgs;
  const out = [`**Tool call \`${name}\`** — argomenti:`, fenced(shownArgs, 'json'), ''];
  if (diff && (whole || name !== 'write_file')) out.push('Diff:', fenced(diff.text, 'diff'), '');
  return out;
}

function renderTurn(group: ChatMessage[], k: number, goal: string | null): string {
  const out: string[] = [`### Turno ${k}`, ''];
  const calls = new Map<string, { name: string; args: string }>();
  for (const m of group) {
    if (m.role === 'user') {
      out.push('**Richiesta utente:**', quote(redactGoal(m.content, goal)), '');
    } else if (m.role === 'assistant') {
      if (m.reasoning_content?.trim()) out.push(`**Ragionamento (clip a ${REASONING_ARCHIVE_CHARS} caratteri):**`, quote(truncateMiddle(m.reasoning_content.trim(), REASONING_ARCHIVE_CHARS)), '');
      if (m.content.trim()) out.push('**Risposta dell’assistente:**', quote(m.content), '');
      for (const tc of m.tool_calls ?? []) {
        calls.set(tc.id, { name: tc.function.name, args: tc.function.arguments });
        out.push(...renderToolCall(tc.function.name, tc.function.arguments));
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

/** What a pointer says about a turn: the real user request, or what the internal prompt was (cycle N, gate kind…). */
function turnLabel(group: ChatMessage[]): string {
  const first = group.find((m) => m.role === 'user');
  if (!first) return '(contesto precedente)';
  return first.turnLabel ?? internalTurnLabel(first.content) ?? first.content.replace(/\s+/g, ' ').trim().slice(0, 60);
}

export interface ArchiveMeta {
  project: string;
  date: Date;
  compactionNo: number;
  /** Text of the ACTIVE /goal (null otherwise): repeated copies of it in archived prompts are replaced by a placeholder. */
  goal: string | null;
  /** Test hook: rotation size (default ARCHIVE_ROTATE_BYTES). */
  rotateBytes?: number;
}

export function sessionFileName(project: string, date: Date): string {
  return `${dateStamp(date)}-${slugify(project, 40)}`;
}

export interface ArchivedTurn {
  path: string;
  k: number;
  label: string;
}

export interface ArchiveResult {
  /** Last archive file written. */
  path: string;
  turns: ArchivedTurn[];
}

/**
 * Appends the compaction to the day's session archive (continuing in `-2`, `-3`… before a file grows past the readable
 * limit; turn numbers restart per file) and returns where every turn went. State blocks and old summaries are skipped.
 */
export async function archiveCompaction(vaultRoot: string, head: readonly ChatMessage[], meta: ArchiveMeta): Promise<ArchiveResult> {
  const groups = groupTurns(head.filter((m) => !isStateMessage(m)));
  if (groups.length === 0) throw new Error('Nessun messaggio da archiviare.');
  const p = (n: number) => String(n).padStart(2, '0');
  const base = sessionFileName(meta.project, meta.date);
  const limit = meta.rotateBytes ?? ARCHIVE_ROTATE_BYTES;
  const nameOf = (part: number) => (part === 1 ? base : `${base}-${part}`);
  const relOf = (part: number) => `${WRITE_DIR}/Sessions/${nameOf(part)}.md`;
  const sizeOf = (part: number) => fsp.stat(path.join(path.resolve(vaultRoot), ...relOf(part).split('/'))).then((st) => st.size, () => -1);
  const sectionHead = `\n## Compattazione ${meta.compactionNo} — ${p(meta.date.getHours())}:${p(meta.date.getMinutes())}\n`;

  let part = 1;
  let size = await sizeOf(part);
  while (size >= limit) size = await sizeOf(++part);
  let exists = size >= 0;
  size = Math.max(0, size);
  let turnNo = exists ? countArchivedTurns(vaultRoot, relOf(part)) : 0;
  let buffered: string[] = [];
  let bufferedBytes = 0;
  const written: ArchivedTurn[] = [];
  const flush = async (): Promise<void> => {
    if (buffered.length === 0) return;
    const header = exists
      ? ''
      : `${buildFrontmatter([['type', 'session-archive'], ['project', meta.project], ['date', dateStamp(meta.date)]])}\n# Sessione ${dateStamp(meta.date)} — ${meta.project}${part > 1 ? ` (parte ${part})` : ''}\n`;
    const text = `${header}${sectionHead}${buffered.join('\n')}\n`;
    await appendSessionArchive(vaultRoot, nameOf(part), text);
    exists = true;
    size += Buffer.byteLength(text);
    buffered = [];
    bufferedBytes = 0;
  };
  for (const g of groups) {
    let body = renderTurn(g, turnNo + 1, meta.goal);
    let bytes = Buffer.byteLength(body);
    while (size + bufferedBytes > 0 && size + bufferedBytes + bytes > limit) {
      await flush();
      part++;
      size = await sizeOf(part);
      exists = size >= 0;
      size = Math.max(0, size);
      turnNo = exists ? countArchivedTurns(vaultRoot, relOf(part)) : 0;
      body = renderTurn(g, turnNo + 1, meta.goal);
      bytes = Buffer.byteLength(body);
    }
    turnNo++;
    buffered.push(body);
    bufferedBytes += bytes;
    written.push({ path: relOf(part), k: turnNo, label: turnLabel(g) });
  }
  await flush();
  return { path: relOf(part), turns: written };
}
