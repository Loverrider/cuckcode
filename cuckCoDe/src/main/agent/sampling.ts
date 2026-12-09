// Sampling presets for Qwen4 (pure).

export interface SamplingPreset {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p?: number;
  presence_penalty?: number;
  repeat_penalty?: number;
  /** DRY (Don't Repeat Yourself) sampling: breaks repetitive reasoning loops without penalizing short code tokens. */
  dry_multiplier?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  dry_penalty_last_n?: number;
}

export interface SamplingParams extends SamplingPreset {
  max_tokens: number;
  /** Native llama-server soft thinking budget (tokens); omitted when thinking is off or explicitly disabled (-1). */
  reasoning_budget_tokens?: number;
  /** Message injected by llama-server right before the end-of-thinking tag when reasoning_budget_tokens is exhausted. */
  reasoning_budget_message?: string;
}

export const DEFAULT_NCTX = 16384;
export const DEFAULT_REASONING_BUDGET = 12288;
export const DEFAULT_REASONING_BUDGET_MESSAGE =
  'I have thought long enough. I will stop reasoning now and immediately emit the next tool call or final answer based on what I know.';

const ANSWER_HEADROOM_TOKENS = 1024;

/**
 * Thinking keeps Qwen's recommended preset plus DRY sampling (`dry_allowed_length: 4`, `dry_penalty_last_n: 4096`):
 * DRY penalizes repeated 5+ token sequences across long reasoning traces to stop circular loops without disturbing
 * short identifiers or syntax. Non-thinking (mechanical) steps write tool calls and code with a heavily quantized
 * model (IQ2_S): lower temperature + min_p cut rare-token noise, and there is NO presence_penalty, repeat_penalty,
 * or DRY — code legitimately repeats brackets, boilerplate, and identifiers.
 *
 * No artificial per-step max_tokens cap is imposed here: generation can use the full free context window (`nCtx`),
 * while llama-server's native soft reasoning budget and `StreamLoopGuard` prevent runaway reasoning loops.
 */
export function getSampling(thinking: boolean): SamplingPreset {
  if (thinking) {
    return {
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      dry_multiplier: 0.8,
      dry_base: 1.75,
      dry_allowed_length: 4,
      dry_penalty_last_n: 4096,
    };
  }
  return { temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05 };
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
  const headroomCap =
    maxTokens > ANSWER_HEADROOM_TOKENS + 256 ? maxTokens - ANSWER_HEADROOM_TOKENS : Math.max(128, Math.floor(maxTokens * 0.75));
  return Math.min(target, headroomCap);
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
