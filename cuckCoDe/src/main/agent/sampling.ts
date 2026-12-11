// Sampling presets for Qwen4 (pure).

/**
 * Logit-penalty-free sampling preset. `presence_penalty`, `repeat_penalty`, `frequency_penalty` and DRY are
 * deliberately NOT representable here: on the IQ2_S quant every logit penalty measurably corrupts long identifiers,
 * Windows paths and C macros (e.g. `OID_802_3_PERMANENT_ADDRESS` -> `OID_802_ _3_PERMANENT_ADDRE SS`).
 */
export interface SamplingPreset {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p?: number;
}

export interface SamplingParams extends SamplingPreset {
  max_tokens: number;
  /** Native llama-server soft thinking budget (tokens); omitted when thinking is off or explicitly disabled (-1). */
  reasoning_budget_tokens?: number;
  /** Message injected by llama-server right before the end-of-thinking tag when reasoning_budget_tokens is exhausted. */
  reasoning_budget_message?: string;
}

export const DEFAULT_NCTX = 16384;
/** Soft `<think>` budget of critical (deep) steps: turn start, debug/plan/boost, /goal audit, after errors/reads/truncations. */
export const DEEP_REASONING_BUDGET = 12288;
/** Soft `<think>` budget of mechanical (lean) thinking steps: after a successful run_command / update_todo / write_file. */
export const LEAN_REASONING_BUDGET = 6144;
/** Budget used when the caller does not choose one (e.g. the explorer's final report). */
export const DEFAULT_REASONING_BUDGET = DEEP_REASONING_BUDGET;
export const DEFAULT_REASONING_BUDGET_MESSAGE =
  'I have thought long enough. I will stop reasoning now and immediately emit the next tool call or final answer based on what I know.';

const ANSWER_HEADROOM_TOKENS = 2048;

/**
 * Official Qwen4 model-card presets. Thinking: temperature 1.0, top_p 0.95, top_k 20, min_p 0. Non-thinking:
 * temperature 0.7, top_p 0.8, top_k 20, min_p 0. NEITHER preset applies any logit penalty (no presence/repeat/frequency
 * penalty, no DRY) ON PURPOSE: the card suggests presence_penalty 1.5 for non-thinking, but penalties corrupt long
 * identifiers, paths and macro names in code, which legitimately repeats brackets and boilerplate. Runaway reasoning
 * is handled by the native soft reasoning budget and by `StreamLoopGuard`, never by penalizing logits.
 *
 * No artificial per-step max_tokens cap is imposed here: generation can use the full free context window (`nCtx`).
 */
export function getSampling(thinking: boolean): SamplingPreset {
  if (thinking) return { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 };
  return { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 };
}

/**
 * Available context budget: `max(256, nCtx - promptTokens - 256)`.
 * When `desired` is omitted/null, uses the entire free context window; otherwise caps at `desired`.
 */
export function clampMaxTokens(desired: number | null | undefined, nCtx: number | null, promptTokens: number): number {
  const ctx = nCtx && nCtx > 0 ? nCtx : DEFAULT_NCTX;
  const available = Math.max(256, ctx - promptTokens - 256);
  if (desired == null || !Number.isFinite(desired) || desired <= 0) return available;
  return Math.max(256, Math.min(desired, available));
}

/**
 * Soft thinking-token budget clamped so `<think>` always leaves headroom inside `maxTokens` for the tool call or
 * final answer. Pass `-1` to disable (`undefined`), `0` for immediate end, or a positive integer override.
 */
export function clampReasoningBudget(
  maxTokens: number,
  desired: number | null | undefined = DEFAULT_REASONING_BUDGET,
): number | undefined {
  if (desired === -1) return undefined;
  if (desired === 0) return 0;
  const target = desired != null && Number.isFinite(desired) && desired > 0 ? Math.floor(desired) : DEFAULT_REASONING_BUDGET;
  // Reserve room for the tool call / final answer so a long reasoning can never starve (truncate) it.
  const headroom = Math.max(ANSWER_HEADROOM_TOKENS, Math.floor(maxTokens * 0.35));
  if (maxTokens - headroom < 256) return Math.max(128, Math.floor(maxTokens * 0.5));
  return Math.min(target, maxTokens - headroom);
}

export function buildSampling(
  thinking: boolean,
  nCtx: number | null,
  promptTokens: number,
  maxOverride?: number | null,
  reasoningBudgetOverride?: number | null,
): SamplingParams {
  const base = getSampling(thinking);
  const max_tokens = clampMaxTokens(maxOverride, nCtx, promptTokens);
  if (!thinking) return { ...base, max_tokens };
  const budget = clampReasoningBudget(max_tokens, reasoningBudgetOverride);
  if (budget === undefined) return { ...base, max_tokens };
  return budget > 0
    ? { ...base, max_tokens, reasoning_budget_tokens: budget, reasoning_budget_message: DEFAULT_REASONING_BUDGET_MESSAGE }
    : { ...base, max_tokens, reasoning_budget_tokens: 0 };
}
