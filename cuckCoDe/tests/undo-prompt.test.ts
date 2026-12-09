// Tests for AgentRunner.undoPrompt, legacy uiId fallback, and wire stripping of uiId.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findApiIndexForUserPrompt } from '../src/main/agent/agent-runner';
import type { ChatMessage } from '../src/main/agent/chat-types';
import type { UiMessage } from '../src/shared/types';
import { createHarness, startMockLlama, waitFor, type Harness, type MockLlama } from './helpers/harness';

let mock: MockLlama;
const harnesses: Harness[] = [];

function setup(): Harness {
  const h = createHarness(mock);
  harnesses.push(h);
  return h;
}

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
});
afterAll(async () => {
  await mock.close();
});
afterEach(() => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  mock.requests.length = 0;
});

describe('AgentRunner.undoPrompt', () => {
  it('rewinds the second turn, returns its exact prompt text, keeps the first turn intact, and never leaks uiId on the wire', async () => {
    const h = setup();
    await h.runner.submit('primo messaggio');
    await h.runner.submit('secondo messaggio da annullare');

    const userMsgs = h.messages().filter((m) => m.kind === 'user');
    expect(userMsgs).toHaveLength(2);

    // Wire requests must never contain internal `uiId`.
    for (const req of mock.requests) {
      for (const m of req.messages) {
        expect('uiId' in m).toBe(false);
      }
    }

    const res = await h.runner.undoPrompt(userMsgs[1].id);
    expect(res).toEqual({ text: 'secondo messaggio da annullare' });

    // UI now contains only the first turn.
    const remainingUsers = h.messages().filter((m) => m.kind === 'user');
    expect(remainingUsers).toHaveLength(1);
    expect(remainingUsers[0].text).toBe('primo messaggio');

    // Sending a revised prompt sees only the first turn + new prompt in LLM history.
    await h.runner.submit('secondo messaggio corretto');
    const lastReq = mock.requests.at(-1)!;
    const sentUsers = lastReq.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    expect(sentUsers).toEqual(['primo messaggio', 'secondo messaggio corretto']);
  });

  it('rewinding the very first prompt resets the conversation cleanly (messages, todos, compactions)', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    const firstUser = h.messages().find((m) => m.kind === 'user')!;
    expect(h.runner.getState().todos.length).toBeGreaterThan(0);

    const res = await h.runner.undoPrompt(firstUser.id);
    expect(res.text).toBe('/goal [[goal]] crea goal.txt');
    expect(h.messages()).toEqual([]);
    expect(h.runner.getState().todos).toEqual([]);
    expect(h.runner.getState().goal).toBeNull();

    // Next turn starts fresh with only 1 user message.
    await h.runner.submit('nuovo inizio');
    const lastReq = mock.requests.at(-1)!;
    expect(lastReq.messages.filter((m) => m.role === 'user').map((m) => String(m.content))).toEqual(['nuovo inizio']);
  });

  it('refuses undoPrompt while the agent is running', async () => {
    const h = setup();
    const run = h.runner.submit('[[slow]] attendi');
    await waitFor(() => h.messages().some((m) => m.kind === 'user'));
    const u = h.messages().find((m) => m.kind === 'user')!;
    await expect(h.runner.undoPrompt(u.id)).rejects.toThrow(/Ferma prima/);
    h.runner.stop();
    await run;
  });

  it('works on legacy saved chats without uiId by ignoring internal synthetic user messages', () => {
    const ui: UiMessage[] = [
      { id: 'u1', kind: 'user', ts: 1, text: 'primo', mode: 'code' },
      { id: 'a1', kind: 'assistant', ts: 2, text: 'ok', reasoning: '', streaming: false, thinking: false, tokPerSec: 40 },
      { id: 'u2', kind: 'user', ts: 3, text: 'secondo', mode: 'code' },
      { id: 'a2', kind: 'assistant', ts: 4, text: 'ok2', reasoning: '', streaming: false, thinking: false, tokPerSec: 40 },
    ];
    const legacyApi: ChatMessage[] = [
      { role: 'user', content: 'primo' },
      { role: 'assistant', content: '' },
      { role: 'user', content: 'Riprendi dal punto di interruzione senza ripetere il testo.' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: '[VERIFICA OBBLIGATORIA PRIMA DI CONCLUDERE]\ntest' },
      { role: 'assistant', content: 'verificato' },
      { role: 'user', content: 'secondo' },
      { role: 'assistant', content: 'ok2' },
    ];
    expect(findApiIndexForUserPrompt(ui, legacyApi, 0)).toBe(0);
    expect(findApiIndexForUserPrompt(ui, legacyApi, 2)).toBe(6);
  });
});
