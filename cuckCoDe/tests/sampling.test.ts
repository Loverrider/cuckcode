import { describe, expect, it } from 'vitest';
import {
  DEEP_REASONING_BUDGET,
  DEFAULT_NCTX,
  DEFAULT_REASONING_BUDGET,
  DEFAULT_REASONING_BUDGET_MESSAGE,
  LEAN_REASONING_BUDGET,
  buildSampling,
  clampMaxTokens,
  clampReasoningBudget,
  getSampling,
} from '../src/main/agent/sampling';

describe('sampling presets', () => {
  it('thinking ON uses the plain Qwen preset (no logit penalties, no DRY)', () => {
    expect(getSampling(true)).toEqual({ temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 });
  });
  it('thinking OFF (mechanical code/edit/tool steps): official non-thinking preset (temp 0.7), no penalties', () => {
    expect(getSampling(false)).toEqual({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 });
  });
  it('ZERO logit penalties on every preset and every built request (IQ2_S corrupts paths/macros under any penalty)', () => {
    const banned = /^(?:dry_|presence_penalty$|repeat_penalty$|frequency_penalty$|repeat_last_n$)/;
    for (const params of [
      getSampling(true),
      getSampling(false),
      buildSampling(true, 65536, 2000),
      buildSampling(false, 65536, 2000),
      buildSampling(true, 16384, 12000, null, LEAN_REASONING_BUDGET),
    ]) {
      expect(Object.keys(params).filter((k) => banned.test(k))).toEqual([]);
    }
    expect(getSampling(true).min_p).toBe(0);
    expect(getSampling(false).min_p).toBe(0);
  });
});

describe('clampMaxTokens', () => {
  it('uses the full free context window when desired is omitted', () => {
    expect(clampMaxTokens(undefined, 65536, 4000)).toBe(65536 - 4000 - 256);
    expect(clampMaxTokens(null, 16384, 1000)).toBe(16384 - 1000 - 256);
  });
  it('honors an explicit lower desired cap when the context is roomy', () => {
    expect(clampMaxTokens(4096, 16384, 1000)).toBe(4096);
    expect(clampMaxTokens(700, 16384, 1000)).toBe(700);
  });
  it('is limited by nCtx - prompt - 256', () => {
    expect(clampMaxTokens(4096, 16384, 13000)).toBe(16384 - 13000 - 256);
    expect(clampMaxTokens(3072, 4096, 2000)).toBe(4096 - 2000 - 256);
  });
  it('never goes below 256', () => {
    expect(clampMaxTokens(4096, 16384, 16000)).toBe(256);
    expect(clampMaxTokens(undefined, 1000, 5000)).toBe(256);
  });
  it('falls back to the default context when nCtx is unknown', () => {
    expect(DEFAULT_NCTX).toBe(16384);
    expect(clampMaxTokens(4096, null, 14000)).toBe(16384 - 14000 - 256);
    expect(clampMaxTokens(undefined, null, 2000)).toBe(16384 - 2000 - 256);
  });
});

describe('clampReasoningBudget', () => {
  it('phase budgets: deep 12288 (default) / lean 6144 when free max_tokens has ample headroom', () => {
    expect(DEEP_REASONING_BUDGET).toBe(12288);
    expect(LEAN_REASONING_BUDGET).toBe(6144);
    expect(DEFAULT_REASONING_BUDGET).toBe(DEEP_REASONING_BUDGET);
    expect(clampReasoningBudget(61280)).toBe(12288);
    expect(clampReasoningBudget(61280, LEAN_REASONING_BUDGET)).toBe(6144);
  });
  it('clamps below max_tokens so thinking always leaves answer headroom on tight contexts', () => {
    expect(clampReasoningBudget(14128)).toBe(14128 - Math.floor(14128 * 0.35)); // medium: 35% headroom
    expect(clampReasoningBudget(4096)).toBe(4096 - 2048); // headroom floor 2048
    expect(clampReasoningBudget(2000)).toBe(1000); // tiny: half
    expect(clampReasoningBudget(256)).toBe(128);
  });
  it('honors explicit overrides (-1 disables, 0 ends immediately, positive caps)', () => {
    expect(clampReasoningBudget(61280, -1)).toBeUndefined();
    expect(clampReasoningBudget(61280, 0)).toBe(0);
    expect(clampReasoningBudget(61280, 4096)).toBe(4096);
    expect(clampReasoningBudget(5000, 4096)).toBe(2952);
  });
});

describe('buildSampling', () => {
  it('uses the full free context window by default and honors explicit overrides (compaction: 700)', () => {
    expect(buildSampling(true, 65536, 2000).max_tokens).toBe(65536 - 2000 - 256);
    expect(buildSampling(false, 65536, 2000).max_tokens).toBe(65536 - 2000 - 256);
    expect(buildSampling(true, 16384, 12000).max_tokens).toBe(16384 - 12000 - 256);
    expect(buildSampling(false, 16384, 2000, 700).max_tokens).toBe(700);
    expect(buildSampling(false, 16384, 2000, 99999).max_tokens).toBe(16384 - 2000 - 256);
    expect(buildSampling(true, 8192, 7000).max_tokens).toBe(8192 - 7000 - 256);
    expect(buildSampling(true, 8192, 7900).max_tokens).toBe(256);
  });

  it('attaches soft reasoning budget + message only on thinking steps and supports -1 disable', () => {
    const on = buildSampling(true, 65536, 2000);
    expect(on.reasoning_budget_tokens).toBe(12288);
    expect(on.reasoning_budget_message).toBe(DEFAULT_REASONING_BUDGET_MESSAGE);
    expect(on.max_tokens).toBe(65536 - 2000 - 256); // the budget never shrinks the free max_tokens

    const lean = buildSampling(true, 65536, 2000, null, LEAN_REASONING_BUDGET);
    expect(lean.reasoning_budget_tokens).toBe(6144);
    expect(lean.max_tokens).toBe(65536 - 2000 - 256);

    const tight = buildSampling(true, 16384, 12000);
    expect(tight.max_tokens).toBe(4128);
    expect(tight.reasoning_budget_tokens).toBe(4128 - 2048);

    const disabled = buildSampling(true, 65536, 2000, null, -1);
    expect(disabled.reasoning_budget_tokens).toBeUndefined();
    expect(disabled.reasoning_budget_message).toBeUndefined();

    const off = buildSampling(false, 65536, 2000);
    expect(off.reasoning_budget_tokens).toBeUndefined();
    expect(off.reasoning_budget_message).toBeUndefined();
  });
});
