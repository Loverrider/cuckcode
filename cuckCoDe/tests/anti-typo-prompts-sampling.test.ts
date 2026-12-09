// Upgrades 7-8: self-review on the real diff before closing + low-noise sampling on mechanical steps
// + soft per-phase reasoning budget on thinking steps, and ZERO logit penalties (no DRY / presence / repeat) anywhere.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resetReasoningSupport, streamChat } from '../src/main/agent/llm-client';
import { buildGoalAuditPrompt, buildSystemPrompt, buildVerificationGatePrompt, GOAL_COMPLETE, VERIFICATION_GATE_MARKER } from '../src/main/agent/prompts';
import { DEEP_REASONING_BUDGET, DEFAULT_REASONING_BUDGET_MESSAGE } from '../src/main/agent/sampling';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

type WireSamplingReq = MockLlama['requests'][number] & {
  repeat_penalty?: number;
  dry_multiplier?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  dry_penalty_last_n?: number;
  reasoning_budget_tokens?: number;
  thinking_budget_tokens?: number;
  reasoning_budget_message?: string;
};

const BANNED_WIRE_KEY = /^(?:dry_|presence_penalty$|repeat_penalty$|frequency_penalty$|repeat_last_n$)/;
const bannedKeys = (r: object): string[] => Object.keys(r).filter((k) => BANNED_WIRE_KEY.test(k));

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

  it('mechanical (non-thinking) steps use temp 0.3 + min_p; thinking steps add the deep soft budget; no logit penalty on any request', async () => {
    const h = createHarness(mock);
    harnesses.push(h);
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    const [first, afterError] = mock.requests as WireSamplingReq[];
    expect(first.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(first).toMatchObject({ temperature: 0.3, top_p: 0.85, top_k: 20, min_p: 0.05 });
    expect(first.reasoning_budget_tokens).toBeUndefined();
    expect(first.reasoning_budget_message).toBeUndefined();

    expect(afterError.chat_template_kwargs?.enable_thinking).toBe(true);
    expect(afterError).toMatchObject({
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      reasoning_budget_tokens: DEEP_REASONING_BUDGET, // after a failure: deep step
      reasoning_budget_message: DEFAULT_REASONING_BUDGET_MESSAGE,
    });
    expect(afterError.min_p).toBeUndefined();
    for (const r of mock.requests) expect(bannedKeys(r)).toEqual([]);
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
    const firstTry = m.requests[0] as WireSamplingReq;
    expect(firstTry.thinking_budget_tokens).toBe(firstTry.reasoning_budget_tokens); // both spellings, same value
    const retry = m.requests[1] as WireSamplingReq;
    expect(retry.reasoning_budget_tokens).toBeUndefined();
    expect(retry.thinking_budget_tokens).toBeUndefined();
    expect(retry.reasoning_budget_message).toBeUndefined();
    expect(retry.temperature).toBe(0.6); // the rest of the preset is kept intact

    const r2 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r2.content).toBe('ok');
    expect(m.requests).toHaveLength(3); // no wasted retry on cached server
    expect((m.requests[2] as WireSamplingReq).reasoning_budget_tokens).toBeUndefined();
  });

  it('never puts DRY or presence/repeat penalties on the wire, thinking or not (no reject/retry round-trip needed)', async () => {
    const m = await startScriptedMock((req) => {
      if (bannedKeys(req as object).length > 0) return { status: 422, errorBody: '{"error":"logit penalty field is not allowed"}' };
      return { text: 'ok' };
    });
    scripted.push(m);
    const msgs = [{ role: 'user' as const, content: 'ciao' }];
    for (const thinking of [true, false]) {
      const r = await streamChat({ baseUrl: m.url, messages: msgs, thinking, nCtx: 65536, promptTokens: 200 });
      expect(r.content).toBe('ok');
    }
    expect(m.requests).toHaveLength(2); // one request each, never a retry
    expect((m.requests[0] as WireSamplingReq).reasoning_budget_tokens).toBe(DEEP_REASONING_BUDGET);
    expect((m.requests[0] as WireSamplingReq).thinking_budget_tokens).toBe(DEEP_REASONING_BUDGET);
    expect((m.requests[1] as WireSamplingReq).reasoning_budget_tokens).toBeUndefined();
    expect((m.requests[1] as WireSamplingReq).temperature).toBe(0.3);
  });
});
