// Upgrade 1: interleaved thinking preserved between tool steps of the SAME turn, stripped on the next turn.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/main/agent/chat-types';
import { estimateTokens, stripReasoning, trimOldToolOutputs } from '../src/main/agent/context';
import { resetReasoningSupport, streamChat } from '../src/main/agent/llm-client';
import { ChatStore, sanitizeHistoryForNextUser, type ChatFile } from '../src/main/services/chat-store';
import { createHarness, makeTempDir, removeDir, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const MOCK_REASONING = 'Analizzo la richiesta e scelgo il passo successivo.';

type WireMsg = { role: string; content?: string | null; tool_calls?: unknown; reasoning_content?: string };
const msgsOf = (r: MockLlama['requests'][number]) => r.messages as WireMsg[];

let mock: MockLlama;
const harnesses: Harness[] = [];
const extraMocks: ScriptedMock[] = [];

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
});
afterAll(async () => {
  await mock.close();
});
afterEach(async () => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  while (extraMocks.length) await extraMocks.pop()?.close();
  mock.requests.length = 0;
  resetReasoningSupport();
});

function setup(): Harness {
  const h = createHarness(mock);
  harnesses.push(h);
  return h;
}

describe('interleaved thinking inside one turn (agent-runner + mock-llama)', () => {
  it('keeps reasoning_content on the tool-calling assistant message for the next step of the same turn', async () => {
    const h = setup();
    await h.runner.submit('[[native-tool]] crea native.txt');
    expect(mock.requests).toHaveLength(2);
    const step2 = msgsOf(mock.requests[1]);
    const caller = step2.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(caller?.reasoning_content).toBe(MOCK_REASONING);
    // The visible content never carries the reasoning, and the UI keeps it separately.
    expect(String(caller?.content ?? '')).not.toContain('Analizzo');
    expect(h.assistants()[0].reasoning).toContain('Analizzo');
  });

  it('keeps every hypothesis of a multi-step turn and the request prefix stays byte-identical (KV cache reuse)', async () => {
    const h = setup();
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    expect(mock.requests.length).toBe(4);
    const last = msgsOf(mock.requests[3]);
    const callers = last.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(callers).toHaveLength(3);
    for (const c of callers) expect(c.reasoning_content).toBe(MOCK_REASONING);
    // Each request is the previous one plus the new messages: nothing earlier in the turn is rewritten.
    for (let i = 1; i < mock.requests.length; i++) {
      const prev = msgsOf(mock.requests[i - 1]);
      const cur = msgsOf(mock.requests[i]).slice(0, prev.length);
      expect(JSON.stringify(cur)).toBe(JSON.stringify(prev));
    }
  });

  it('strips the reasoning of concluded turns when the next user turn starts', async () => {
    const h = setup();
    await h.runner.submit('[[native-tool]] crea native.txt');
    await h.runner.submit('[[cmd-fail-then-fix]] ora la build');
    const firstOfTurn2 = msgsOf(mock.requests[2]);
    expect(firstOfTurn2.some((m) => m.reasoning_content !== undefined)).toBe(false);
    // ...while the steps of the new turn carry their own reasoning again.
    const laterOfTurn2 = msgsOf(mock.requests.at(-1)!);
    const withReasoning = laterOfTurn2.filter((m) => m.reasoning_content !== undefined);
    expect(withReasoning.length).toBe(3);
    const firstTurnCallerIdx = laterOfTurn2.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(laterOfTurn2[firstTurnCallerIdx].reasoning_content).toBeUndefined();
  });

  it('think off: no reasoning, no reasoning_content field at all', async () => {
    const h = setup();
    h.runner.setThink('off');
    await h.runner.submit('[[native-tool]] crea native.txt');
    expect(msgsOf(mock.requests[1]).some((m) => 'reasoning_content' in m)).toBe(false);
  });

  it('a stopped turn and a saved/reopened chat stay valid (legacy files without the field load fine)', async () => {
    const h = setup();
    await h.runner.submit('[[native-tool]] crea native.txt');
    await h.runner.idle();
    const active = h.runner.getActiveChat()!;
    const file = await h.chats.load(active.projectRoot, active.chatId);
    expect(file).not.toBeNull();
    // Legacy file: no reasoning_content anywhere.
    const legacy: ChatFile = { ...file!, messages: stripReasoning(file!.messages) };
    await h.runner.openChat(legacy);
    await h.runner.submit('ciao di nuovo');
    const req = msgsOf(mock.requests.at(-1)!);
    expect(req.some((m) => m.reasoning_content !== undefined)).toBe(false);
    expect(h.assistants().at(-1)?.text).toBeTruthy();
  });
});

describe('pure helpers', () => {
  const turn: ChatMessage[] = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'list_dir', arguments: '{}' } }], reasoning_content: 'ipotesi A' },
    { role: 'tool', tool_call_id: 'a', name: 'list_dir', content: 'x'.repeat(2000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'b', type: 'function', function: { name: 'read_file', arguments: '{}' } }], reasoning_content: 'ipotesi B' },
    { role: 'tool', tool_call_id: 'b', name: 'read_file', content: 'y'.repeat(2000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'read_file', arguments: '{}' } }], reasoning_content: 'ipotesi C' },
    { role: 'tool', tool_call_id: 'c', name: 'read_file', content: 'z'.repeat(2000) },
  ];

  it('estimateTokens counts reasoning_content', () => {
    expect(estimateTokens(turn)).toBeGreaterThan(estimateTokens(stripReasoning(turn)));
  });

  it('stripReasoning removes only the field and keeps untouched messages identical', () => {
    const out = stripReasoning(turn);
    expect(out.some((m) => 'reasoning_content' in m)).toBe(false);
    expect(out[0]).toBe(turn[0]);
    expect(out[2]).toBe(turn[2]);
    expect(out[1]).toEqual({ role: 'assistant', content: '', tool_calls: turn[1].tool_calls });
    expect(turn[1].reasoning_content).toBe('ipotesi A'); // input not mutated
  });

  it('sanitizeHistoryForNextUser drops the reasoning of the concluded turn', () => {
    const out = sanitizeHistoryForNextUser(turn);
    expect(out.some((m) => m.reasoning_content !== undefined)).toBe(false);
    expect(out.at(-1)?.role).toBe('assistant'); // trailing tool closed with a marker
  });

  it('trimOldToolOutputs (compaction stage 1) drops reasoning of old rounds but keeps the last two rounds', () => {
    const { messages, changed } = trimOldToolOutputs(turn, 2, 600);
    expect(messages[1].reasoning_content).toBeUndefined();
    expect(messages[3].reasoning_content).toBe('ipotesi B');
    expect(messages[5].reasoning_content).toBe('ipotesi C');
    expect(messages[2].content.length).toBeLessThan(2000);
    expect(changed).toBe(2); // 1 reasoning + 1 tool output
  });

  it('ChatStore round-trips messages with and without reasoning_content', async () => {
    const dir = makeTempDir('cuck-chat-reasoning');
    try {
      const store = new ChatStore(dir);
      const file: ChatFile = {
        version: 1,
        id: 'chat-reasoning-1',
        projectRoot: dir,
        title: 'r',
        titleCustom: false,
        createdAt: 1,
        updatedAt: 2,
        messages: turn,
        ui: [{ id: 'u', kind: 'user', ts: 1, text: 'u1', mode: 'code' }],
        todos: [],
        lastPlan: null,
        planReady: false,
        goal: null,
        compactions: 0,
      };
      await store.save(file);
      const back = await store.load(dir, file.id);
      expect(back?.messages[1].reasoning_content).toBe('ipotesi A');
      expect(back?.messages[0].reasoning_content).toBeUndefined();
    } finally {
      removeDir(dir);
    }
  });
});

describe('llm-client native reasoning_content and safe fallback', () => {
  const withReasoning: ChatMessage[] = [
    { role: 'user', content: 'ciao' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'list_dir', arguments: '{}' } }], reasoning_content: 'ipotesi' },
    { role: 'tool', tool_call_id: 'a', name: 'list_dir', content: 'ok' },
  ];
  const call = (url: string, messages: ChatMessage[] = withReasoning) =>
    streamChat({ baseUrl: url, messages, thinking: true, nCtx: 16384, promptTokens: 100 });

  it('sends reasoning_content natively when the server accepts it', async () => {
    const m = await startScriptedMock(() => ({ text: 'ok' }));
    extraMocks.push(m);
    const r = await call(m.url);
    expect(r.content).toBe('ok');
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0].messages[1].reasoning_content).toBe('ipotesi');
  });

  it('retries once without reasoning_content when the server rejects it, then strips it for that server', async () => {
    const m = await startScriptedMock((req) =>
      req.messages.some((x) => x.reasoning_content !== undefined) ? { status: 400, errorBody: '{"error":"unknown field reasoning_content"}' } : { text: 'ok' },
    );
    extraMocks.push(m);
    const r1 = await call(m.url);
    expect(r1.content).toBe('ok');
    expect(m.requests).toHaveLength(2);
    expect(m.requests[1].messages.some((x) => 'reasoning_content' in x)).toBe(false);
    const r2 = await call(m.url);
    expect(r2.content).toBe('ok');
    expect(m.requests).toHaveLength(3); // no wasted round trip anymore
    expect(m.requests[2].messages.some((x) => 'reasoning_content' in x)).toBe(false);
  });

  it('does not blame reasoning_content for unrelated server errors', async () => {
    const m = await startScriptedMock(() => ({ status: 500, errorBody: 'template crash' }));
    extraMocks.push(m);
    await expect(call(m.url)).rejects.toThrow(/HTTP 500/);
    expect(m.requests).toHaveLength(2); // one retry without the field
    await expect(call(m.url)).rejects.toThrow(/HTTP 500/);
    expect(m.requests[2].messages[1].reasoning_content).toBe('ipotesi'); // not marked as unsupported
  });

  it('never retries requests without reasoning_content and never retries 503 (model loading)', async () => {
    const m = await startScriptedMock(() => ({ status: 400 }));
    extraMocks.push(m);
    await expect(call(m.url, [{ role: 'user', content: 'x' }])).rejects.toThrow(/HTTP 400/);
    expect(m.requests).toHaveLength(1);
    const loading = await startScriptedMock(() => ({ status: 503 }));
    extraMocks.push(loading);
    await expect(call(loading.url)).rejects.toThrow(/503/);
    expect(loading.requests).toHaveLength(1);
  });
});
