// Pillar 5: context hygiene on long /goal runs (earlier auto-compaction for IQ2_S attention).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { trimOldToolOutputs } from '../src/main/agent/context';
import { SessionWorkingMemory } from '../src/main/agent/working-memory';
import type { ChatMessage } from '../src/main/agent/chat-types';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';

describe('/goal effective compaction threshold', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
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
  const thresholds = (h: Harness, inGoal: boolean) =>
    h.events.flatMap((e) => (e.type === 'state' && (e.state.mode === 'goal') === inGoal && e.state.context.used > 0 ? [e.state.context.threshold] : []));

  it('caps the threshold at 0.62 during /goal without touching the user default (0.72)', async () => {
    expect(DEFAULT_SETTINGS.compactThreshold).toBe(0.72);
    const h = createHarness(mock, { goalAutoApprove: true });
    harnesses.push(h);
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    const inGoal = thresholds(h, true);
    expect(inGoal.length).toBeGreaterThan(0);
    expect(new Set(inGoal)).toEqual(new Set([0.62]));
    expect(h.settings.compactThreshold).toBe(0.72);

    await h.runner.submit('[[native-tool]] crea native.txt');
    expect(thresholds(h, false).at(-1)).toBe(0.72); // normal turns keep the user setting
  });

  it('never raises a stricter user threshold', async () => {
    const h = createHarness(mock, { goalAutoApprove: true, compactThreshold: 0.55 });
    harnesses.push(h);
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(new Set(thresholds(h, true))).toEqual(new Set([0.55]));
  });
});

describe('trimOldToolOutputs keeps the last 2 rounds intact and compresses superseded run_command / read_file outputs', () => {
  it('compresses old outputs (head + tail kept), leaves the 2 most recent rounds byte-identical', () => {
    const big = (tag: string) => `${tag}-START ${'x'.repeat(3000)} ${tag}-END ExitCode: 1`;
    const msgs: ChatMessage[] = [{ role: 'user', content: 'goal' }];
    const tools = ['run_command', 'read_file', 'run_command', 'read_file'];
    tools.forEach((name, i) => {
      msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } }] });
      msgs.push({ role: 'tool', tool_call_id: `c${i}`, name, content: big(`R${i}`) });
    });
    const { messages, changed } = trimOldToolOutputs(msgs);
    expect(changed).toBe(2);
    const outputs = messages.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(outputs[0].length).toBeLessThan(700);
    expect(outputs[0]).toContain('R0-START');
    expect(outputs[0]).toContain('ExitCode: 1'); // the tail (exit code / last errors) survives
    expect(outputs[1]).toContain('R1-END ExitCode: 1');
    expect(outputs[2]).toBe(big('R2'));
    expect(outputs[3]).toBe(big('R3'));
  });

  it('shrinks the long string arguments of OLD write_file/edit_file calls (valid JSON, path kept), never the recent ones', () => {
    const file = `export function f() {\n${'  return 1;\n'.repeat(400)}}\n`;
    const msgs: ChatMessage[] = [{ role: 'user', content: 'goal' }];
    for (let i = 0; i < 4; i++) {
      const args = JSON.stringify({ path: `src/m${i}.js`, content: file });
      msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `w${i}`, type: 'function', function: { name: 'write_file', arguments: args } }] });
      msgs.push({ role: 'tool', tool_call_id: `w${i}`, name: 'write_file', content: 'ok' });
    }
    const { messages, changed } = trimOldToolOutputs(msgs);
    expect(changed).toBe(2);
    const calls = messages.flatMap((m) => m.tool_calls ?? []);
    const old = JSON.parse(calls[0].function.arguments) as { path: string; content: string };
    expect(old.path).toBe('src/m0.js');
    expect(old.content).toMatch(/^\[… \d+ caratteri omessi: già applicati su disco/);
    expect(calls[0].function.arguments.length).toBeLessThan(200);
    expect(JSON.parse(calls[1].function.arguments).path).toBe('src/m1.js');
    expect(calls[2].function.arguments).toBe(JSON.stringify({ path: 'src/m2.js', content: file }));
    expect(calls[3].function.arguments).toBe(JSON.stringify({ path: 'src/m3.js', content: file }));
    // short or non-JSON arguments are left untouched
    const tiny: ChatMessage[] = [
      { role: 'user', content: 'g' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
      { role: 'tool', tool_call_id: 'a', name: 'read_file', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'b', type: 'function', function: { name: 'write_file', arguments: `not json ${'y'.repeat(900)}` } }] },
      { role: 'tool', tool_call_id: 'b', name: 'write_file', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c', name: 'list_dir', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'd', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'd', name: 'list_dir', content: 'x' },
    ];
    expect(trimOldToolOutputs(tiny).changed).toBe(0);
  });
});

describe('SessionWorkingMemory goal contract (requirements survive compaction, 0 GPU)', () => {
  const todos = [
    { title: 'Lettura reale del buffer del dispositivo', status: 'done' },
    { title: 'Servizio di rete collegato al driver', status: 'in_progress' },
    { title: 'Pannello di stato sopra il servizio reale', status: 'pending' },
  ];

  it('renders the active goal and only the OPEN requirements at the top of the block and of the compaction notes', () => {
    const wm = new SessionWorkingMemory();
    wm.recordEdit('src/net/adapter.c', 10, 0);
    wm.setGoalContract('integra driver, servizio di rete e pannello di stato', todos);
    const block = wm.renderPromptBlock();
    const lines = block.split('\n');
    expect(lines[0]).toBe('<session_working_memory>');
    expect(lines[1]).toBe('Obiettivo /goal attivo (NON ridurre lo scope, nessun mockup): integra driver, servizio di rete e pannello di stato');
    expect(lines[2]).toBe('Requisiti ancora aperti: Servizio di rete collegato al driver · Pannello di stato sopra il servizio reale');
    expect(lines[3]).toMatch(/^File modificati in questa chat: src\/net\/adapter\.c/);
    expect(block).not.toContain('Lettura reale del buffer');
    // the compaction summary carries the same anchor, so it survives every compaction of the context
    const notes = wm.renderCompactionNotes();
    expect(notes.split('\n')[0]).toContain('Obiettivo /goal attivo (NON ridurre lo scope, nessun mockup): integra driver');
    expect(notes).toContain('Requisiti ancora aperti: Servizio di rete collegato al driver | Pannello di stato sopra il servizio reale');
  });

  it('clips the goal (450) and the open items (10 × 90 chars); updates on every checklist change', () => {
    const wm = new SessionWorkingMemory();
    const many = Array.from({ length: 14 }, (_, i) => ({ title: `Modulo ${i} ${'x'.repeat(120)}`, status: 'pending' }));
    wm.setGoalContract('g'.repeat(900), many);
    const c = wm.getGoalContract();
    expect(c?.goal.length).toBe(450);
    expect(c?.openItems).toHaveLength(10);
    expect(c?.openItems.every((t) => t.length <= 90)).toBe(true);
    wm.setGoalContract('obiettivo', [{ title: 'unico', status: 'done' }]);
    expect(wm.renderPromptBlock()).not.toContain('Requisiti ancora aperti');
    expect(wm.renderPromptBlock()).toContain('Obiettivo /goal attivo');
  });

  it('is fully backward compatible without a contract; cleared by clearGoalContract/reset, preserved by hydrateFromUi', () => {
    const wm = new SessionWorkingMemory();
    expect(wm.renderPromptBlock()).toBe('');
    expect(wm.renderCompactionNotes()).toBe('');
    wm.setGoalContract('obiettivo', todos);
    wm.hydrateFromUi([]);
    expect(wm.renderPromptBlock()).toContain('Obiettivo /goal attivo');
    wm.clearGoalContract();
    expect(wm.renderPromptBlock()).toBe('');
    wm.setGoalContract('obiettivo', todos);
    wm.reset();
    expect(wm.getGoalContract()).toBeNull();
    expect(wm.renderPromptBlock()).toBe('');
  });
});

describe('/goal anchors its contract in the working memory of every turn', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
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
  const lastUser = (r: MockLlama['requests'][number]) => String([...r.messages].reverse().find((m) => m.role === 'user')?.content ?? '');

  it('goal text + open checklist items reach the model during the goal (synced after update_todo) and disappear after it', async () => {
    const h = createHarness(mock, { goalAutoApprove: true });
    harnesses.push(h);
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(h.runner.getState().goal?.phase).toBe('done');
    const auditTurn = mock.requests.find((r) => lastUser(r).includes('AUDIT OBBLIGATORIO'));
    const wm = lastUser(auditTurn!);
    expect(wm).toContain('<session_working_memory>');
    expect(wm).toContain('Obiettivo /goal attivo (NON ridurre lo scope, nessun mockup): [[goal]] crea goal.txt');
    expect(wm).toMatch(/Requisiti ancora aperti: .*Verificare il risultato/);

    mock.requests.length = 0;
    await h.runner.submit('[[native-tool]] crea native.txt');
    expect(mock.requests.length).toBeGreaterThan(0);
    expect(mock.requests.every((r) => !JSON.stringify(r.messages).includes('Obiettivo /goal attivo'))).toBe(true);
  });
});
