// Upgrade 4: phase-adaptive thinking (deep vs lean per step of a turn, free up to nCtx).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildSampling, getSampling } from '../src/main/agent/sampling';
import { decideStepThinking, decideThinking, type ThinkInput } from '../src/main/agent/thinking';
import type { Mode, ThinkSetting } from '../src/shared/types';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const input = (think: ThinkSetting, mode: Mode = 'code', extra: Partial<ThinkInput> = {}): ThinkInput => ({ think, mode, message: 'ok', ...extra });

describe('decideStepThinking (pure)', () => {
  it('off never thinks, whatever the phase, and imposes no artificial maxTokens cap', () => {
    for (const s of [{ step: 0 }, { step: 3, afterFailure: true }, { step: 2, afterCodeRead: true }, { step: 1, afterTruncation: true }]) {
      expect(decideStepThinking(input('off', 'debug', { isAudit: true }), s)).toEqual({ thinking: false, depth: 'lean', reason: 'off' });
    }
  });

  it('on: deep at turn start and on critical steps, lean on mechanical steps, always free up to nCtx', () => {
    expect(decideStepThinking(input('on'), { step: 0 })).toMatchObject({ thinking: true, depth: 'deep', reason: 'turn-start' });
    expect(decideStepThinking(input('on'), { step: 1 })).toMatchObject({ thinking: true, depth: 'lean', reason: 'lean' });
    expect(decideStepThinking(input('on'), { step: 2, afterFailure: true })).toMatchObject({ thinking: true, depth: 'deep', reason: 'error' });
    expect(decideStepThinking(input('on'), { step: 2, afterCodeRead: true })).toMatchObject({ thinking: true, depth: 'deep', reason: 'pre-edit' });
    expect(decideStepThinking(input('on'), { step: 2, afterTruncation: true })).toMatchObject({ thinking: true, depth: 'deep', reason: 'truncated' });
    expect(decideStepThinking(input('on'), { step: 1 }).maxTokens).toBeUndefined();
  });

  it('auto: no thinking on mechanical steps, full thinking on critical ones', () => {
    expect(decideStepThinking(input('auto'), { step: 0 })).toEqual({ thinking: false, depth: 'lean', reason: 'lean' });
    expect(decideStepThinking(input('auto'), { step: 1, afterFailure: true })).toEqual({ thinking: true, depth: 'deep', reason: 'error' });
    expect(decideStepThinking(input('auto'), { step: 1, afterCodeRead: true })).toMatchObject({ thinking: true, reason: 'pre-edit' });
    // Long / complex request: deep at the start of the turn, then lean again.
    const complex = input('auto', 'code', { message: 'progetta il refactor dell’architettura' });
    expect(decideStepThinking(complex, { step: 0 })).toMatchObject({ thinking: true, reason: 'turn-start' });
    expect(decideStepThinking(complex, { step: 1 })).toMatchObject({ thinking: false });
  });

  it('debug / plan / boost are always deep; /goal audit is deep; goal cycle 1 starts deep, later cycles lean', () => {
    for (const mode of ['debug', 'plan', 'boost'] as Mode[]) {
      for (const think of ['auto', 'on'] as ThinkSetting[]) {
        expect(decideStepThinking(input(think, mode), { step: 5 })).toMatchObject({ thinking: true, depth: 'deep', reason: 'mode' });
      }
    }
    expect(decideStepThinking(input('auto', 'goal', { isAudit: true, goalCycle: 4 }), { step: 3 })).toMatchObject({ thinking: true, reason: 'audit' });
    expect(decideStepThinking(input('auto', 'goal', { goalCycle: 1 }), { step: 0 })).toMatchObject({ thinking: true, reason: 'turn-start' });
    expect(decideStepThinking(input('auto', 'goal', { goalCycle: 2 }), { step: 0 })).toMatchObject({ thinking: false });
    expect(decideStepThinking(input('on', 'goal', { goalCycle: 2 }), { step: 3 })).toMatchObject({ thinking: true, depth: 'lean' });
  });

  it('stays coherent with the per-turn decideThinking at step 0 and uses free nCtx in buildSampling', () => {
    for (const mode of ['code', 'ask', 'review', 'grill', 'no-question', 'debug', 'plan', 'boost'] as Mode[]) {
      for (const message of ['ciao', 'perché questa race condition?', 'x'.repeat(700)]) {
        const t = input('auto', mode, { message });
        expect(decideStepThinking(t, { step: 0 }).thinking).toBe(decideThinking(t));
      }
    }
    expect(getSampling(true)).toMatchObject({
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      dry_multiplier: 0.8,
      dry_base: 1.75,
      dry_allowed_length: 4,
      dry_penalty_last_n: 4096,
    });
    expect(buildSampling(true, 65536, 2000)).toMatchObject({
      top_p: 0.95,
      max_tokens: 65536 - 2000 - 256,
      reasoning_budget_tokens: 12288,
    });
    expect(buildSampling(false, 65536, 2000).max_tokens).toBe(65536 - 2000 - 256);
    expect(buildSampling(false, 65536, 2000).reasoning_budget_tokens).toBeUndefined();
    expect(buildSampling(false, 65536, 2000, 700).max_tokens).toBe(700);
  });
});

describe('agent-runner applies per-step thinking with free nCtx budget (mock on port 0)', () => {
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
  const thinkingFlags = (m: MockLlama) => m.requests.map((r) => r.chat_template_kwargs?.enable_thinking);

  it('on: thinks on every step and never clamps max_tokens artificially below free nCtx', async () => {
    const h = setup();
    h.nCtx.value = 65536;
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    // run_command (fails) -> write_file fixed.txt -> run_command (passes) -> final text
    expect(thinkingFlags(mock)).toEqual([true, true, true, true]);
    expect(mock.requests.every((r) => (r.max_tokens ?? 0) > 50_000)).toBe(true);
    expect(h.runner.getState().thinkActive).toBe(true);
  });

  it('auto: thinking only on the step right after the error, with full nCtx budget throughout', async () => {
    const h = setup();
    h.nCtx.value = 65536;
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    expect(thinkingFlags(mock)).toEqual([false, true, false, false]);
    expect(mock.requests.every((r) => (r.max_tokens ?? 0) > 50_000)).toBe(true);
    const wire = mock.requests as Array<MockLlama['requests'][number] & { dry_multiplier?: number; reasoning_budget_tokens?: number }>;
    expect(wire[0].dry_multiplier).toBeUndefined();
    expect(wire[0].reasoning_budget_tokens).toBeUndefined();
    expect(wire[1].dry_multiplier).toBe(0.8);
    expect(wire[1].reasoning_budget_tokens).toBe(12288);
    expect(wire[2].dry_multiplier).toBeUndefined();
    expect(wire[2].reasoning_budget_tokens).toBeUndefined();
    expect(h.runner.getState().thinkActive).toBe(false);
  });

  it('off: never thinks even after errors, still allowed full free nCtx', async () => {
    const h = setup();
    h.nCtx.value = 65536;
    h.runner.setThink('off');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    expect(mock.requests.every((r) => r.chat_template_kwargs?.enable_thinking === false && (r.max_tokens ?? 0) > 50_000)).toBe(true);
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
    expect(thinkingFlags(m)[0]).toBe(false);
    expect(thinkingFlags(m)[1]).toBe(true); // after read_file app.js
    expect(thinkingFlags(m)[2]).toBe(false); // after a clean edit: lean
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
    expect(thinkingFlags(m)[1]).toBe(true); // after the syntax error
    expect(toolMsgs(2).at(-1)).toContain('Sintassi OK');
    expect(thinkingFlags(m)[2]).toBe(false); // clean again: lean
  });

  it('auto: a truncated generation with visible text escalates the next step to thinking ON', async () => {
    const m = await startScriptedMock((_req, i) => (i === 0 ? { text: 'Prima parte', finish: 'length' } : { text: 'Seconda parte.' }));
    scripted.push(m);
    const h = setup(m);
    h.runner.setThink('auto');
    await h.runner.submit('scrivi una risposta');
    expect(thinkingFlags(m)).toEqual([false, true]);
  });
});
