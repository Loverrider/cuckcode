import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/main/agent/chat-types';
import {
  SUMMARY_HEADER,
  buildSummaryMessage,
  buildSummaryRequest,
  calibrationFrom,
  dropOldestUntil,
  estimateTokens,
  splitForSummary,
  tailStartIndex,
  trimOldToolOutputs,
  truncateMiddle,
} from '../src/main/agent/context';

const user = (content: string): ChatMessage => ({ role: 'user', content });
const asst = (content: string): ChatMessage => ({ role: 'assistant', content });
const call = (id: string): ChatMessage => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }],
});
const tool = (id: string, content: string): ChatMessage => ({ role: 'tool', tool_call_id: id, name: 'read_file', content });

/** user, then n tool rounds each with a big output, then final answer */
function conversation(rounds: number, size = 3000): ChatMessage[] {
  const m: ChatMessage[] = [user('fai X')];
  for (let i = 0; i < rounds; i++) m.push(call(`c${i}`), tool(`c${i}`, `out${i}-`.padEnd(size, 'x')));
  m.push(asst('fatto'));
  return m;
}

describe('estimateTokens / calibration', () => {
  it('uses chars/3.6 + 8 per message (+ tool_calls JSON)', () => {
    expect(estimateTokens([user('a'.repeat(36))])).toBe(10 + 8);
    expect(estimateTokens([user('')])).toBe(8);
    const withCall = estimateTokens([call('c1')]);
    expect(withCall).toBeGreaterThan(8 + 10);
  });
  it('scales with the calibration ratio', () => {
    const base = estimateTokens([user('a'.repeat(360))]);
    expect(estimateTokens([user('a'.repeat(360))], 1.5)).toBe(Math.round(base * 1.5));
  });
  it('clamps the real/estimated ratio to 0.6-1.6', () => {
    expect(calibrationFrom(1000, 1000)).toBe(1);
    expect(calibrationFrom(100, 1000)).toBe(0.6);
    expect(calibrationFrom(5000, 1000)).toBe(1.6);
    expect(calibrationFrom(0, 1000)).toBe(1);
    expect(calibrationFrom(1000, 0)).toBe(1);
    expect(calibrationFrom(1200, 1000)).toBeCloseTo(1.2);
  });
});

describe('truncateMiddle', () => {
  it('keeps head and tail with an omitted-chars marker', () => {
    const t = `HEAD${'-'.repeat(2000)}TAIL`;
    const r = truncateMiddle(t, 600);
    expect(r.length).toBeLessThanOrEqual(600);
    expect(r.startsWith('HEAD')).toBe(true);
    expect(r.endsWith('TAIL')).toBe(true);
    expect(r).toMatch(/\[… \d+ caratteri omessi …\]/);
  });
  it('leaves short text untouched', () => {
    expect(truncateMiddle('short', 600)).toBe('short');
  });
});

describe('stage 1: trimOldToolOutputs', () => {
  it('shrinks tool outputs older than the last 2 rounds to ~600 chars', () => {
    const msgs = conversation(5);
    const { messages, changed } = trimOldToolOutputs(msgs);
    expect(changed).toBe(3);
    const tools = messages.filter((m) => m.role === 'tool');
    expect(tools.slice(0, 3).every((t) => t.content.length <= 600)).toBe(true);
    expect(tools.slice(3).every((t) => t.content.length === 3000)).toBe(true);
    expect(messages).toHaveLength(msgs.length);
    expect(msgs.filter((m) => m.role === 'tool')[0].content.length).toBe(3000); // input not mutated
  });
  it('does nothing with <= 2 rounds and is idempotent', () => {
    expect(trimOldToolOutputs(conversation(2)).changed).toBe(0);
    const once = trimOldToolOutputs(conversation(5)).messages;
    expect(trimOldToolOutputs(once).changed).toBe(0);
  });
  it('keeps already short outputs', () => {
    const m = conversation(4, 100);
    expect(trimOldToolOutputs(m).changed).toBe(0);
  });
});

describe('stage 2 helpers: splitForSummary', () => {
  it('keeps the recent tail and never splits assistant.tool_calls <-> tool', () => {
    const msgs = conversation(6); // 1 + 12 + 1 = 14 messages
    for (let tail = 1; tail <= 10; tail++) {
      const { head, tail: kept } = splitForSummary(msgs, tail);
      expect(head.length + kept.length).toBe(msgs.length);
      expect(kept[0].role).not.toBe('tool');
      // every tool message in the tail has its assistant call in the tail
      const ids = new Set(kept.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []));
      for (const m of kept) if (m.role === 'tool') expect(ids.has(m.tool_call_id!)).toBe(true);
    }
  });
  it('tailStartIndex moves back over a tool result', () => {
    const msgs = [user('a'), call('c'), tool('c', 'r'), asst('ok')];
    expect(tailStartIndex(msgs, 2)).toBe(1); // would start at the tool message -> include its call
  });
  it('returns an empty head for short histories', () => {
    expect(splitForSummary([user('a'), asst('b')], 6).head).toHaveLength(0);
  });
});

describe('summary request / message', () => {
  it('builds a user message with the mandatory header', () => {
    const m = buildSummaryMessage('  obiettivo...  ');
    expect(m.role).toBe('user');
    expect(m.content).toBe(`${SUMMARY_HEADER}\nobiettivo...`);
    expect(SUMMARY_HEADER).toBe('[RIEPILOGO DEL CONTESTO PRECEDENTE]');
  });
  it('request = system prompt + flattened head + final instruction, with no tool roles', () => {
    const req = buildSummaryRequest(conversation(2), 16384);
    expect(req[0].role).toBe('system');
    expect(req[0].content).toMatch(/Obiettivo/);
    expect(req.at(-1)?.role).toBe('user');
    expect(req.slice(1).every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true);
  });
  it('clips the head to fit a small context window', () => {
    const req = buildSummaryRequest(conversation(20, 5000), 2000);
    expect(estimateTokens(req)).toBeLessThan(2000);
  });
});

describe('fallback: dropOldestUntil', () => {
  it('drops the oldest groups until under the target while keeping tool pairs coherent', () => {
    const msgs = conversation(8);
    const target = Math.floor(estimateTokens(msgs) / 2);
    const out = dropOldestUntil(msgs, target);
    expect(out.length).toBeLessThan(msgs.length);
    expect(estimateTokens(out)).toBeLessThanOrEqual(target);
    expect(out[0].role).not.toBe('tool');
    const ids = new Set(out.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []));
    for (const m of out) if (m.role === 'tool') expect(ids.has(m.tool_call_id!)).toBe(true);
  });
  it('always keeps at least the last group', () => {
    const out = dropOldestUntil(conversation(3), 1);
    expect(out.length).toBeGreaterThanOrEqual(1);
  });
  it('is a no-op when already under target', () => {
    const msgs = conversation(1, 10);
    expect(dropOldestUntil(msgs, 100000)).toEqual(msgs);
  });
});
