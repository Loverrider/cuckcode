// Sampling presets for Qwen4 (pure).

export interface SamplingParams {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p?: number;
  presence_penalty?: number;
  max_tokens: number;
}

export const DEFAULT_NCTX = 16384;

/**
 * Generation budgets (max_tokens) per step depth. `deep` = full thinking on critical steps (turn start, after reading
 * code / before editing, after an error, debug/plan/boost, /goal audit); `lean` = capped thinking on mechanical steps
 * (exploration, verification after an edit) so a runaway reasoning cannot burn minutes at local tok/s;
 * `nonThinking` = answers without reasoning.
 */
export const THINK_BUDGET = { deep: 8192, lean: 4096, nonThinking: 3072 } as const;

/**
 * Thinking keeps Qwen's recommended preset. Non-thinking (mechanical) steps write tool calls and code with a heavily
 * quantized model (IQ2_S): lower temperature + min_p cut the rare-token noise that produces typos, and there is NO
 * presence_penalty — llama.cpp applies it to the last 64 tokens, where code legitimately repeats brackets and
 * identifiers, so a penalty there misspells names and drops closing braces.
 */
export function getSampling(thinking: boolean): SamplingParams {
  if (thinking) {
    return { temperature: 0.6, top_p: 0.95, top_k: 20, max_tokens: THINK_BUDGET.deep };
  }
  return { temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05, max_tokens: THINK_BUDGET.nonThinking };
}

/** max_tokens = max(256, min(desired, nCtx - promptTokens - 256)). */
export function clampMaxTokens(desired: number, nCtx: number | null, promptTokens: number): number {
  const ctx = nCtx && nCtx > 0 ? nCtx : DEFAULT_NCTX;
  return Math.max(256, Math.min(desired, ctx - promptTokens - 256));
}

export function buildSampling(thinking: boolean, nCtx: number | null, promptTokens: number, maxOverride?: number): SamplingParams {
  const base = getSampling(thinking);
  const desired = maxOverride !== undefined ? Math.min(maxOverride, base.max_tokens) : base.max_tokens;
  return { ...base, max_tokens: clampMaxTokens(desired, nCtx, promptTokens) };
}
