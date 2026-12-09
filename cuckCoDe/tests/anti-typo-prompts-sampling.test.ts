// Upgrades 7-8: self-review on the real diff before closing + low-noise sampling on mechanical steps
// + DRY anti-loop sampling and soft reasoning budget on thinking steps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resetReasoningSupport, streamChat } from '../src/main/agent/llm-client';
import { buildGoalAuditPrompt, buildSystemPrompt, buildVerificationGatePrompt, GOAL_COMPLETE, VERIFICATION_GATE_MARKER } from '../src/main/agent/prompts';
import { DEFAULT_REASONING_BUDGET_MESSAGE } from '../src/main/agent/sampling';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

type WireSamplingReq = MockLlama['requests'][number] & {
  repeat_penalty?: number;
  dry_multiplier?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  dry_penalty_last_n?: number;
  reasoning_budget_tokens?: number;
  reasoning_budget_message?: string;
};

describe('self-review prompts', () => {
  it('the verification gate asks for a diff self-review and surgical edits, keeping the existing rules', () => {
    const gate = buildVerificationGatePrompt(['src/app.ts'], false);
    expect(gate).toContain(VERIFICATION_GATE_MARKER);
    expect(gate).toContain('SELF-REVIEW DELLE MODIFICHE');
    expect(gate).toContain('`git_diff`');
    expect(gate).toMatch(/read_file` mirato/);
    expect(gate).toMatch(/nomi di variabili\/import storpiati/);
    expect(gate).toMatch(/mai riscrivere un file lungo con `write_file`/);
    expect(gate).toMatch(/NON alzare `timeout_sec`/i);
  });

  it('the /goal audit includes the diff self-review before GOAL_COMPLETE', () => {
    const audit = buildGoalAuditPrompt('obiettivo X');
    const review = audit.indexOf('Self-review del diff reale');
    expect(review).toBeGreaterThan(0);
    expect(audit.indexOf(GOAL_COMPLETE)).toBeGreaterThan(review);
    expect(audit).toContain('`git_diff`');
    expect(audit).toMatch(/edit_file` chirurgici/);
  });

  it('the system protocol prefers surgical edit_file and a final diff self-review (all modes)', () => {
    for (const mode of ['code', 'goal', 'debug', 'no-question'] as const) {
      const p = buildSystemPrompt({ mode, workspace: 'C:\\ws' });
      expect(p).toContain('Preferisci sempre `edit_file` chirurgici');
      expect(p).toContain('self-review del diff');
      expect(p).toContain('TESTING OBBLIGATORIO END-TO-END');
    }
  });
});

describe('anti-typo & DRY sampling on the wire (mock llama on port 0)', () => {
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
    resetReasoningSupport();
  });

  it('mechanical (non-thinking) steps stay clean; thinking steps add DRY + soft reasoning budget without presence/repeat penalties', async () => {
    const h = createHarness(mock);
    harnesses.push(h);
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    const [first, afterError] = mock.requests as WireSamplingReq[];
    expect(first.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(first).toMatchObject({ temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05 });
    expect(first.presence_penalty).toBeUndefined();
    expect(first.repeat_penalty).toBeUndefined();
    expect(first.dry_multiplier).toBeUndefined();
    expect(first.reasoning_budget_tokens).toBeUndefined();
    expect(first.reasoning_budget_message).toBeUndefined();

    expect(afterError.chat_template_kwargs?.enable_thinking).toBe(true);
    expect(afterError).toMatchObject({
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      dry_multiplier: 0.8,
      dry_base: 1.75,
      dry_allowed_length: 4,
      dry_penalty_last_n: 4096,
      reasoning_budget_message: DEFAULT_REASONING_BUDGET_MESSAGE,
    });
    expect(afterError.reasoning_budget_tokens).toBeGreaterThan(0);
    expect(afterError.reasoning_budget_tokens).toBeLessThanOrEqual(12288);
    expect(afterError.min_p).toBeUndefined();
    expect(afterError.presence_penalty).toBeUndefined();
    expect(afterError.repeat_penalty).toBeUndefined();
  });

  it('retries once without reasoning_budget_* when a server rejects it and remembers that server', async () => {
    const m = await startScriptedMock((req) => {
      const r = req as WireSamplingReq;
      if (r.reasoning_budget_tokens !== undefined) {
        return { status: 400, errorBody: '{"error":"unknown parameter reasoning_budget_tokens"}' };
      }
      return { text: 'ok' };
    });
    scripted.push(m);
    const msgs = [{ role: 'user' as const, content: 'ciao' }];
    const r1 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r1.content).toBe('ok');
    expect(m.requests).toHaveLength(2);
    const retry = m.requests[1] as WireSamplingReq;
    expect(retry.reasoning_budget_tokens).toBeUndefined();
    expect(retry.reasoning_budget_message).toBeUndefined();
    expect(retry.dry_multiplier).toBe(0.8); // DRY kept intact

    const r2 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r2.content).toBe('ok');
    expect(m.requests).toHaveLength(3); // no wasted retry on cached server
    expect((m.requests[2] as WireSamplingReq).reasoning_budget_tokens).toBeUndefined();
  });

  it('retries once without dry_* when a server rejects DRY sampling and remembers that server', async () => {
    const m = await startScriptedMock((req) => {
      const r = req as WireSamplingReq;
      if (r.dry_multiplier !== undefined) {
        return { status: 422, errorBody: '{"error":"extra field dry_multiplier is not allowed"}' };
      }
      return { text: 'ok' };
    });
    scripted.push(m);
    const msgs = [{ role: 'user' as const, content: 'ciao' }];
    const r1 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r1.content).toBe('ok');
    expect(m.requests).toHaveLength(2);
    const retry = m.requests[1] as WireSamplingReq;
    expect(retry.dry_multiplier).toBeUndefined();
    expect(retry.dry_base).toBeUndefined();
    expect(retry.dry_allowed_length).toBeUndefined();
    expect(retry.dry_penalty_last_n).toBeUndefined();
    expect(retry.reasoning_budget_tokens).toBe(12288); // budget kept intact

    await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(m.requests).toHaveLength(3);
    expect((m.requests[2] as WireSamplingReq).dry_multiplier).toBeUndefined();
  });
});
