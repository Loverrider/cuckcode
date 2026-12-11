// Context budgeting and compaction helpers (pure).
import type { ChatMessage } from './chat-types';

export const CHARS_PER_TOKEN = 3.6;
export const PER_MESSAGE_OVERHEAD = 8;
export const OMITTED_MARKER_RE = /\[… \d+ caratteri omessi …\]/;

export function estimateMessageChars(m: ChatMessage): number {
  let chars = typeof m.content === 'string' ? m.content.length : 0;
  if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  if (typeof m.reasoning_content === 'string') chars += m.reasoning_content.length;
  return chars;
}

/** Removes interleaved `reasoning_content` (concluded turns / compaction). Untouched messages keep their identity. */
export function stripReasoning(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.reasoning_content === undefined) return m;
    const { reasoning_content: _drop, ...rest } = m;
    return rest;
  });
}

/** Raw (uncalibrated) token estimate: chars/3.6 + 8 per message. */
export function estimateTokens(messages: readonly ChatMessage[], calibration = 1): number {
  let total = 0;
  for (const m of messages) total += Math.ceil(estimateMessageChars(m) / CHARS_PER_TOKEN) + PER_MESSAGE_OVERHEAD;
  return Math.round(total * calibration);
}

/** Ratio real/estimated prompt tokens, clamped to [0.6, 1.6]. */
export function calibrationFrom(realPromptTokens: number, estimated: number): number {
  if (!(realPromptTokens > 0) || !(estimated > 0)) return 1;
  return Math.min(1.6, Math.max(0.6, realPromptTokens / estimated));
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = (n: number) => `\n[… ${n} caratteri omessi …]\n`;
  const budget = Math.max(0, maxChars - marker(text.length).length);
  const head = Math.ceil(budget / 2);
  const tail = Math.floor(budget / 2);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}${marker(omitted)}${tail > 0 ? text.slice(text.length - tail) : ''}`;
}

export interface TrimResult {
  messages: ChatMessage[];
  changed: number;
}

/** Longest string argument kept verbatim in an old tool call (write_file content, edit_file old/new strings). */
const OLD_CALL_ARG_MAX = 400;

/**
 * Old write_file / edit_file calls carry whole files in their arguments, a pure duplicate of what is on disk (a 9-module
 * goal kept ~30k chars of them in a 32k window). Long string fields become a short placeholder; the JSON stays valid.
 */
function shrinkCallArguments(args: string): string {
  if (args.length <= OLD_CALL_ARG_MAX) return args;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return args;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length > OLD_CALL_ARG_MAX) {
      out[k] = `[… ${v.length} caratteri omessi: già applicati su disco, rileggi il file con read_file se servono …]`;
      changed = true;
    } else {
      out[k] = v;
    }
  }
  return changed ? JSON.stringify(out) : args;
}

/**
 * Stage 1: shrink tool outputs older than the last `keepRounds` tool rounds to `maxChars`, shrink the long string
 * arguments of those older calls and drop their interleaved reasoning (the recent rounds keep everything).
 */
export function trimOldToolOutputs(messages: readonly ChatMessage[], keepRounds = 2, maxChars = 600): TrimResult {
  const roundStarts: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) roundStarts.push(i);
  });
  if (roundStarts.length <= keepRounds) return { messages: [...messages], changed: 0 };
  const cutoff = roundStarts[roundStarts.length - keepRounds];
  let changed = 0;
  const out = messages.map((m, i) => {
    if (i < cutoff && m.role === 'assistant' && (m.reasoning_content !== undefined || m.tool_calls?.length)) {
      let next: ChatMessage = m;
      if (m.reasoning_content !== undefined) {
        const { reasoning_content: _drop, ...rest } = m;
        next = rest;
      }
      if (m.tool_calls?.length) {
        const calls = m.tool_calls.map((c) => {
          const a = shrinkCallArguments(c.function.arguments);
          return a === c.function.arguments ? c : { ...c, function: { ...c.function, arguments: a } };
        });
        if (calls.some((c, j) => c !== m.tool_calls?.[j])) next = { ...next, tool_calls: calls };
      }
      if (next !== m) changed++;
      return next;
    }
    if (i >= cutoff || m.role !== 'tool') return m;
    if (m.content.length <= maxChars || OMITTED_MARKER_RE.test(m.content)) return m;
    changed++;
    return { ...m, content: truncateMiddle(m.content, maxChars) };
  });
  return { messages: out, changed };
}

/** Index where the "recent tail" starts, never splitting an assistant.tool_calls <-> tool group. */
export function tailStartIndex(messages: readonly ChatMessage[], tailCount: number): number {
  let start = Math.max(0, messages.length - tailCount);
  while (start > 0 && messages[start]?.role === 'tool') start--;
  return start;
}

export interface SummarySplit {
  head: ChatMessage[];
  tail: ChatMessage[];
}

export function splitForSummary(messages: readonly ChatMessage[], tailCount = 6): SummarySplit {
  const start = tailStartIndex(messages, tailCount);
  return { head: messages.slice(0, start), tail: messages.slice(start) };
}

export const SUMMARY_SYSTEM_PROMPT =
  'Sei un assistente che comprime lo stato di una sessione di coding. Riassumi in italiano, in modo denso e fedele, ' +
  'SENZA inventare nulla. Il riassunto DEVE contenere queste sezioni: Obiettivo, Decisioni prese, File toccati, ' +
  'Stato della checklist, Prossimi passi. Massimo 350 parole.';

export const SUMMARY_REQUEST_TEXT =
  'Genera ora il riassunto compatto dello stato di lavoro (obiettivo, decisioni, file toccati, stato checklist, prossimi passi).';

export const SUMMARY_HEADER = '[RIEPILOGO DEL CONTESTO PRECEDENTE]';

export function buildSummaryMessage(summary: string): ChatMessage {
  return { role: 'user', content: `${SUMMARY_HEADER}\n${summary.trim()}` };
}

const LAST_COMMAND_LINE = 'Ultimo comando eseguito:';

/**
 * /goal compaction state rebuilt by the program, without an LLM call. On a 32k window Qwen4 compacted ~every 2
 * tool rounds (37 LLM summaries in a 90-min /goal): each one re-processed the head as a separate conversation on
 * the single llama-server slot and generated up to 700 tokens (~35 s). The summary input was already clipped tool
 * outputs, so it mostly restated what the checklist, the goal pin and the working memory hold verbatim.
 */
export function buildGoalCompactionSummary(head: readonly ChatMessage[], todos: readonly { title: string; status: string }[]): string {
  const reads: string[] = [];
  let lastCmd: { command: string; id: string } | null = null;
  let lastNote = '';
  let carriedCmd = '';
  for (const m of head) {
    if (m.role === 'user' && m.content.startsWith(SUMMARY_HEADER)) {
      carriedCmd = m.content.split('\n').find((l) => l.startsWith(LAST_COMMAND_LINE)) ?? carriedCmd;
      continue;
    }
    if (m.role !== 'assistant') continue;
    if (m.content.trim()) lastNote = m.content.trim();
    for (const c of m.tool_calls ?? []) {
      let a: Record<string, unknown> = {};
      try {
        a = JSON.parse(c.function.arguments) as Record<string, unknown>;
      } catch {
        a = {};
      }
      if (c.function.name === 'read_file' && typeof a.path === 'string' && !reads.includes(a.path)) reads.push(a.path);
      if (c.function.name === 'run_command' && typeof a.command === 'string') lastCmd = { command: a.command, id: c.id };
    }
  }
  const done = todos.filter((t) => t.status === 'done').length;
  const lines = ['Compattazione /goal: stato ricostruito dal programma (nessun riassunto del modello).'];
  if (todos.length) lines.push(`Checklist (${done}/${todos.length} completati):`, ...todos.map((t) => `- [${t.status}] ${t.title}`));
  if (reads.length) {
    lines.push(
      `File letti prima della compattazione: ${reads.slice(-12).join(', ')}. Il loro contenuto non è più nel contesto: se ti serve, rileggi solo le righe necessarie (read_file con start_line/end_line).`,
    );
  }
  if (lastCmd) {
    const out = head.find((m) => m.role === 'tool' && m.tool_call_id === lastCmd?.id)?.content ?? '';
    lines.push(`${LAST_COMMAND_LINE} \`${truncateMiddle(lastCmd.command, 200)}\` → ${truncateMiddle(out.replace(/\s+\n/g, '\n'), 700) || '(nessun output)'}`);
  } else if (carriedCmd) {
    lines.push(carriedCmd);
  }
  if (lastNote) lines.push(`Ultima tua nota: ${truncateMiddle(lastNote, 600)}`);
  return lines.join('\n');
}

/** Messages for the summarization request: head clipped so the request itself fits the context window. */
export function buildSummaryRequest(head: readonly ChatMessage[], nCtx: number, calibration = 1, focus?: string | null): ChatMessage[] {
  const perMessageCap = 2000;
  let body: ChatMessage[] = head.map((m) => ({
    role: m.role === 'tool' ? 'user' : m.role === 'system' ? 'user' : m.role,
    content:
      m.role === 'tool'
        ? `[risultato tool ${m.name ?? ''}] ${truncateMiddle(m.content, 800)}`
        : truncateMiddle(
            m.tool_calls && m.tool_calls.length
              ? `${m.content}\n[chiamate tool: ${m.tool_calls.map((t) => `${t.function.name}(${truncateMiddle(t.function.arguments, 200)})`).join(', ')}]`
              : m.content,
            perMessageCap,
          ),
  }));
  const budget = Math.max(512, Math.floor(nCtx * 0.6));
  while (body.length > 1 && estimateTokens(body, calibration) > budget) body = body.slice(1);
  const topic = (focus ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    ...body,
    { role: 'user', content: topic ? `${SUMMARY_REQUEST_TEXT}\nConcentrati soprattutto su: ${topic}` : SUMMARY_REQUEST_TEXT },
  ];
}

/** Groups of messages that must stay together (assistant tool_calls + its tool results). */
function groupBoundaries(messages: readonly ChatMessage[]): number[] {
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') continue;
    starts.push(i);
  }
  return starts;
}

/** Fallback: drop the oldest groups until the estimate is <= target, keeping tool pairs coherent. */
export function dropOldestUntil(messages: readonly ChatMessage[], targetTokens: number, calibration = 1): ChatMessage[] {
  let current = [...messages];
  while (current.length > 1 && estimateTokens(current, calibration) > targetTokens) {
    const starts = groupBoundaries(current);
    if (starts.length <= 1) break;
    current = current.slice(starts[1]);
  }
  return current;
}
