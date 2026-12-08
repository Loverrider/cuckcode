// Upgrade 4: phase-adaptive thinking (deep vs lean budget per step of a turn).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildSampling, getSampling, THINK_BUDGET } from '../src/main/agent/sampling';
import { decideStepThinking, decideThinking, type ThinkInput } from '../src/main/agent/thinking';
import type { Mode, ThinkSetting } from '../src/shared/types';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const input = (think: ThinkSetting, mode: Mode = 'code', extra: Partial<ThinkInput> = {}): ThinkInput => ({ think, mode, message: 'ok', ...extra });

describe('decideStepThinking (pure)', () => {
  it('off never thinks, whatever the phase', () => {
    for (const s of [{ step: 0 }, { step: 3, afterFailure: true }, { step: 2, afterCodeRead: true }, { step: 1, afterTruncation: true }]) {
      expect(decideStepThinking(input('off', 'debug', { isAudit: true }), s)).toEqual({ thinking: false, maxTokens: 3072, depth: 'lean', reason: 'off' });
    }
  });

  it('on: deep at turn start and on critical steps, lean (capped thinking) on mechanical steps', () => {
    expect(decideStepThinking(input('on'), { step: 0 })).toMatchObject({ thinking: true, maxTokens: 8192, depth: 'deep', reason: 'turn-start' });
    expect(decideStepThinking(input('on'), { step: 1 })).toMatchObject({ thinking: true, maxTokens: 4096, depth: 'lean' });
    expect(decideStepThinking(input('on'), { step: 2, afterFailure: true })).toMatchObject({ maxTokens: 8192, reason: 'error' });
    expect(decideStepThinking(input('on'), { step: 2, afterCodeRead: true })).toMatchObject({ maxTokens: 8192, reason: 'pre-edit' });
    expect(decideStepThinking(input('on'), { step: 2, afterTruncation: true })).toMatchObject({ maxTokens: 8192, reason: 'truncated' });
  });

  it('auto: no thinking on mechanical steps, full thinking on critical ones', () => {
    expect(decideStepThinking(input('auto'), { step: 0 })).toEqual({ thinking: false, maxTokens: 3072, depth: 'lean', reason: 'lean' });
    expect(decideStepThinking(input('auto'), { step: 1, afterFailure: true })).toEqual({ thinking: true, maxTokens: 8192, depth: 'deep', reason: 'error' });
    expect(decideStepThinking(input('auto'), { step: 1, afterCodeRead: true })).toMatchObject({ thinking: true, reason: 'pre-edit' });
    // Long / complex request: deep at the start of the turn, then lean again.
    const complex = input('auto', 'code', { message: 'progetta il refactor dell’architettura' });
    expect(decideStepThinking(complex, { step: 0 })).toMatchObject({ thinking: true, reason: 'turn-start' });
    expect(decideStepThinking(complex, { step: 1 })).toMatchObject({ thinking: false });
  });

  it('debug / plan / boost are always deep; /goal audit is deep; goal cycle 1 starts deep, later cycles lean', () => {
    for (const mode of ['debug', 'plan', 'boost'] as Mode[]) {
      for (const think of ['auto', 'on'] as ThinkSetting[]) {
        expect(decideStepThinking(input(think, mode), { step: 5 })).toMatchObject({ thinking: true, maxTokens: 8192, reason: 'mode' });
      }
    }
    expect(decideStepThinking(input('auto', 'goal', { isAudit: true, goalCycle: 4 }), { step: 3 })).toMatchObject({ thinking: true, reason: 'audit' });
    expect(decideStepThinking(input('auto', 'goal', { goalCycle: 1 }), { step: 0 })).toMatchObject({ thinking: true, reason: 'turn-start' });
    expect(decideStepThinking(input('auto', 'goal', { goalCycle: 2 }), { step: 0 })).toMatchObject({ thinking: false });
    expect(decideStepThinking(input('on', 'goal', { goalCycle: 2 }), { step: 3 })).toMatchObject({ thinking: true, maxTokens: 4096 });
  });

  it('stays coherent with the per-turn decideThinking at step 0 and with the sampling profiles', () => {
    for (const mode of ['code', 'ask', 'review', 'grill', 'no-question', 'debug', 'plan', 'boost'] as Mode[]) {
      for (const message of ['ciao', 'perché questa race condition?', 'x'.repeat(700)]) {
        const t = input('auto', mode, { message });
        expect(decideStepThinking(t, { step: 0 }).thinking).toBe(decideThinking(t));
      }
    }
    expect(THINK_BUDGET).toEqual({ deep: 8192, lean: 4096, nonThinking: 3072 });
    expect(getSampling(true)).toMatchObject({ temperature: 0.6, top_p: 0.95, top_k: 20, max_tokens: THINK_BUDGET.deep });
    expect(buildSampling(true, 16384, 2000, THINK_BUDGET.lean)).toMatchObject({ top_p: 0.95, max_tokens: 4096 });
    expect(buildSampling(false, 16384, 2000, THINK_BUDGET.deep).max_tokens).toBe(3072);
  });
});

describe('agent-runner applies the per-step budget (mock on port 0)', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
  const scripted: ScriptedMock[] = [];
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(async () => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    while (scripted.length) await scripted.pop()?.close();
    mock.requests.length = 0;
  });
  const setup = (m: MockLlama = mock): Harness => {
    const h = createHarness(m);
    harnesses.push(h);
    return h;
  };
  const budgets = (m: MockLlama) => m.requests.map((r) => [r.chat_template_kwargs?.enable_thinking, r.max_tokens]);

  it('on: deep start, deep right after the failing command, lean on verification steps', async () => {
    const h = setup();
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    // run_command (fails) -> write_file fixed.txt -> run_command (passes) -> final text
    expect(budgets(mock)).toEqual([
      [true, 8192],
      [true, 8192],
      [true, 4096],
      [true, 4096],
    ]);
    expect(h.runner.getState().thinkActive).toBe(true);
  });

  it('auto: thinking only on the step right after the error', async () => {
    const h = setup();
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    expect(budgets(mock)).toEqual([
      [false, 3072],
      [true, 8192],
      [false, 3072],
      [false, 3072],
    ]);
    expect(h.runner.getState().thinkActive).toBe(false);
  });

  it('off: never thinks even after errors', async () => {
    const h = setup();
    h.runner.setThink('off');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    expect(budgets(mock).every(([t, max]) => t === false && max === 3072)).toBe(true);
  });

  it('auto: deep after reading a code file (pre-edit), lean after the edit', async () => {
    const m = await startScriptedMock((_req, i) => {
      if (i === 0) return { toolCalls: [{ name: 'read_file', args: { path: 'app.js' } }] };
      if (i === 1) return { toolCalls: [{ name: 'edit_file', args: { path: 'app.js', old_string: 'alpha', new_string: 'beta' } }] };
      return { text: 'Fatto.' };
    });
    scripted.push(m);
    const h = setup(m);
    h.runner.setThink('auto');
    fs.writeFileSync(path.join(h.root, 'app.js'), 'const alpha = 1;\nconsole.log(1);\n');
    await h.runner.submit('rinomina la variabile');
    expect(h.tools().map((t) => [t.tool, t.status])).toEqual([
      ['read_file', 'done'],
      ['edit_file', 'done'],
    ]);
    expect(budgets(m)[0]).toEqual([false, 3072]);
    expect(budgets(m)[1]).toEqual([true, 8192]); // after read_file app.js
    expect(budgets(m)[2][0]).toBe(false); // after a clean edit: lean
  });

  it('auto: syntax errors found by the automatic diagnostics trigger deep thinking on the next step', async () => {
    const m = await startScriptedMock((_req, i) => {
      if (i === 0) return { toolCalls: [{ name: 'write_file', args: { path: 'config.json', content: '{ "a": 1, }' } }] };
      if (i === 1) return { toolCalls: [{ name: 'write_file', args: { path: 'config.json', content: '{ "a": 1 }' } }] };
      return { text: 'Corretto.' };
    });
    scripted.push(m);
    const h = setup(m);
    h.runner.setThink('auto');
    await h.runner.submit('crea config.json');
    const toolMsgs = (i: number) => m.requests[i].messages.filter((x) => x.role === 'tool').map((x) => String(x.content));
    expect(toolMsgs(1).at(-1)).toContain('[DIAGNOSTICA AUTOMATICA — ERRORI SINTATTICI RILEVATI]');
    expect(budgets(m)[1]).toEqual([true, 8192]); // after the syntax error
    expect(toolMsgs(2).at(-1)).toContain('Sintassi OK');
    expect(budgets(m)[2][0]).toBe(false); // clean again: lean
  });

  it('auto: a truncated generation escalates the next step to the deep budget', async () => {
    const m = await startScriptedMock((_req, i) => (i === 0 ? { text: 'Prima parte', finish: 'length' } : { text: 'Seconda parte.' }));
    scripted.push(m);
    const h = setup(m);
    h.runner.setThink('auto');
    await h.runner.submit('scrivi una risposta');
    expect(budgets(m)).toEqual([
      [false, 3072],
      [true, 8192],
    ]);
  });
});
