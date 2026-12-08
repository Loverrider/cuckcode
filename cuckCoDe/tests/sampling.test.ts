import { describe, expect, it } from 'vitest';
import { DEFAULT_NCTX, buildSampling, clampMaxTokens, getSampling } from '../src/main/agent/sampling';

describe('sampling presets', () => {
  it('thinking ON', () => {
    expect(getSampling(true)).toEqual({ temperature: 0.6, top_p: 0.95, top_k: 20, max_tokens: 8192 });
  });
  it('thinking OFF (mechanical steps): low-noise anti-typo preset', () => {
    expect(getSampling(false)).toEqual({ temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05, max_tokens: 3072 });
  });
  it('thinking ON has no presence_penalty or min_p; OFF uses min_p and never a presence_penalty (it misspells repeated code identifiers)', () => {
    expect(getSampling(true).presence_penalty).toBeUndefined();
    expect(getSampling(true).min_p).toBeUndefined();
    expect(getSampling(false).min_p).toBe(0.05);
    expect(getSampling(false).presence_penalty).toBeUndefined();
  });
});

describe('clampMaxTokens', () => {
  it('uses the desired value when the context is roomy', () => {
    expect(clampMaxTokens(4096, 16384, 1000)).toBe(4096);
  });
  it('is limited by nCtx - prompt - 256', () => {
    expect(clampMaxTokens(4096, 16384, 13000)).toBe(16384 - 13000 - 256);
    expect(clampMaxTokens(3072, 4096, 2000)).toBe(4096 - 2000 - 256);
  });
  it('never goes below 256', () => {
    expect(clampMaxTokens(4096, 16384, 16000)).toBe(256);
    expect(clampMaxTokens(4096, 1000, 5000)).toBe(256);
  });
  it('falls back to the default context when nCtx is unknown', () => {
    expect(DEFAULT_NCTX).toBe(16384);
    expect(clampMaxTokens(4096, null, 14000)).toBe(16384 - 14000 - 256);
  });
});

describe('buildSampling', () => {
  it('combines preset and clamp, honoring a lower override (compaction: 700)', () => {
    expect(buildSampling(true, 16384, 2000).max_tokens).toBe(8192);
    expect(buildSampling(true, 16384, 12000).max_tokens).toBe(16384 - 12000 - 256);
    expect(buildSampling(false, 16384, 2000).max_tokens).toBe(3072);
    expect(buildSampling(false, 16384, 2000, 700).max_tokens).toBe(700);
    expect(buildSampling(false, 16384, 2000, 99999).max_tokens).toBe(3072);
    expect(buildSampling(true, 8192, 7000).max_tokens).toBe(8192 - 7000 - 256);
    expect(buildSampling(true, 8192, 7900).max_tokens).toBe(256);
  });
});
