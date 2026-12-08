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

/**
 * Stage 1: shrink tool outputs older than the last `keepRounds` tool rounds to `maxChars` and drop the
 * interleaved reasoning of those older rounds (the recent rounds keep it: the model is still reasoning on them).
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
    if (i < cutoff && m.role === 'assistant' && m.reasoning_content !== undefined) {
      changed++;
      const { reasoning_content: _drop, ...rest } = m;
      return rest;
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

/** Messages for the summarization request: head clipped so the request itself fits the context window. */
export function buildSummaryRequest(head: readonly ChatMessage[], nCtx: number, calibration = 1): ChatMessage[] {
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
  return [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    ...body,
    { role: 'user', content: SUMMARY_REQUEST_TEXT },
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
