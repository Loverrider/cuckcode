import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NCTX,
  DEFAULT_REASONING_BUDGET,
  DEFAULT_REASONING_BUDGET_MESSAGE,
  buildSampling,
  clampMaxTokens,
  clampReasoningBudget,
  getSampling,
} from '../src/main/agent/sampling';

describe('sampling presets', () => {
  it('thinking ON uses Qwen preset + DRY anti-loop sampling', () => {
    expect(getSampling(true)).toEqual({
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      dry_multiplier: 0.8,
      dry_base: 1.75,
      dry_allowed_length: 4,
      dry_penalty_last_n: 4096,
    });
  });
  it('thinking OFF (mechanical steps): low-noise anti-typo preset without DRY or repetition penalties', () => {
    expect(getSampling(false)).toEqual({ temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05 });
  });
  it('never sets presence_penalty or repeat_penalty on either preset; DRY is thinking-only', () => {
    const on = getSampling(true);
    const off = getSampling(false);
    expect(on.presence_penalty).toBeUndefined();
    expect(on.repeat_penalty).toBeUndefined();
    expect(on.min_p).toBeUndefined();
    expect(off.min_p).toBe(0.05);
    expect(off.presence_penalty).toBeUndefined();
    expect(off.repeat_penalty).toBeUndefined();
    expect(off.dry_multiplier).toBeUndefined();
    expect(off.dry_base).toBeUndefined();
    expect(off.dry_allowed_length).toBeUndefined();
    expect(off.dry_penalty_last_n).toBeUndefined();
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
  it('defaults to 12288 when free max_tokens has ample headroom', () => {
    expect(DEFAULT_REASONING_BUDGET).toBe(12288);
    expect(clampReasoningBudget(61280)).toBe(12288);
    expect(clampReasoningBudget(14128)).toBe(12288);
  });
  it('clamps below max_tokens so thinking always leaves answer headroom on tight contexts', () => {
    expect(clampReasoningBudget(4096)).toBe(4096 - 1024);
    expect(clampReasoningBudget(936)).toBe(Math.floor(936 * 0.75));
    expect(clampReasoningBudget(256)).toBe(192);
  });
  it('honors explicit overrides (-1 disables, 0 ends immediately, positive caps)', () => {
    expect(clampReasoningBudget(61280, -1)).toBeUndefined();
    expect(clampReasoningBudget(61280, 0)).toBe(0);
    expect(clampReasoningBudget(61280, 4096)).toBe(4096);
    expect(clampReasoningBudget(2000, 4096)).toBe(2000 - 1024);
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

    const tight = buildSampling(true, 16384, 12000);
    expect(tight.max_tokens).toBe(4128);
    expect(tight.reasoning_budget_tokens).toBe(4128 - 1024);

    const disabled = buildSampling(true, 65536, 2000, null, -1);
    expect(disabled.reasoning_budget_tokens).toBeUndefined();
    expect(disabled.reasoning_budget_message).toBeUndefined();

    const off = buildSampling(false, 65536, 2000);
    expect(off.reasoning_budget_tokens).toBeUndefined();
    expect(off.reasoning_budget_message).toBeUndefined();
  });
});
