// OpenAI-compatible streaming client for llama-server (no electron).
import type { ChatMessage, WireToolCall } from './chat-types';
import { stripReasoning } from './context';
import { isLoopbackUrl } from './security';
import { buildSampling } from './sampling';
import type { ToolSchema } from './tools';
import { StreamSplitter } from './thinking';

export const DEFAULT_MODEL = 'qwen4-35b-a3b-abliterated';
const DELTA_THROTTLE_MS = 40;
const STATS_INTERVAL_MS = 250;
/** HTTP statuses after which a request carrying `reasoning_content` is retried once without it. */
const REASONING_RETRY_STATUS: ReadonlySet<number> = new Set([400, 422, 500]);
/** Servers (normalized base URL) that rejected `reasoning_content` in input messages: it is stripped for them. */
const reasoningRejected = new Set<string>();

/** Test hook: forget which servers rejected native `reasoning_content`. */
export function resetReasoningSupport(): void {
  reasoningRejected.clear();
}

function hasReasoningContent(m: ChatMessage): boolean {
  return typeof m.reasoning_content === 'string' && m.reasoning_content.length > 0;
}

export class LlmConnectionError extends Error {
  constructor(public readonly baseUrl: string) {
    super(`Qwen4 non è raggiungibile su ${baseUrl}. Avvialo dalla barra in alto.`);
    this.name = 'LlmConnectionError';
  }
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface StreamParams {
  baseUrl: string;
  model?: string | null;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  thinking: boolean;
  nCtx: number | null;
  /** Estimated prompt tokens, used to clamp max_tokens. */
  promptTokens: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Visible deltas (inline <think> moved to reasoning, <tool_call> blocks hidden), throttled ~40 ms. */
  onDelta?: (d: { text?: string; reasoning?: string }) => void;
  /** Live tok/s about every 250 ms. */
  onStats?: (s: { tokPerSec: number; completionTokens: number }) => void;
}

export interface StreamResult {
  /** Raw assistant content (may include <think> and <tool_call> blocks). */
  content: string;
  /** Native reasoning_content only. */
  reasoning: string;
  toolCalls: WireToolCall[];
  usage: Usage | null;
  timings: { predicted_per_second?: number; predicted_n?: number } | null;
  tokPerSec: number;
  finishReason: string | null;
}

interface SseChunk {
  usage?: Usage;
  timings?: { predicted_per_second?: number; predicted_n?: number };
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
}

function abortError(): Error {
  const e = new Error('Interrotto dall’utente.');
  e.name = 'AbortError';
  return e;
}

export async function streamChat(p: StreamParams): Promise<StreamResult> {
  if (!isLoopbackUrl(p.baseUrl)) throw new Error('URL del server non consentito: solo loopback (127.0.0.1, localhost, [::1]).');
  const sampling = buildSampling(p.thinking, p.nCtx, p.promptTokens, p.maxTokens);
  const baseKey = p.baseUrl.replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    model: p.model || DEFAULT_MODEL,
    messages: p.messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: sampling.temperature,
    top_p: sampling.top_p,
    top_k: sampling.top_k,
    max_tokens: sampling.max_tokens,
    chat_template_kwargs: { enable_thinking: p.thinking },
  };
  if (sampling.min_p !== undefined) body.min_p = sampling.min_p;
  if (sampling.presence_penalty !== undefined) body.presence_penalty = sampling.presence_penalty;
  if (p.tools && p.tools.length > 0) {
    body.tools = p.tools;
    body.tool_choice = 'auto';
  }

  const send = async (messages: ChatMessage[]): Promise<Response> => {
    body.messages = messages;
    try {
      return await fetch(`${baseKey}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-qwen4', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: p.signal,
      });
    } catch (err) {
      if (p.signal?.aborted || (err as Error).name === 'AbortError') throw abortError();
      throw new LlmConnectionError(p.baseUrl);
    }
  };
  // Interleaved thinking: reasoning_content travels natively (llama-server --jinja feeds it to the chat template).
  const nativeReasoning = p.messages.some(hasReasoningContent);
  let res = await send(nativeReasoning && reasoningRejected.has(baseKey) ? stripReasoning(p.messages) : p.messages);
  if (!res.ok && nativeReasoning && !reasoningRejected.has(baseKey) && REASONING_RETRY_STATUS.has(res.status)) {
    // Safe fallback for servers/templates that refuse reasoning_content in input messages: resend once without it
    // (the pre-interleaving behaviour) and remember the server only if that really fixes the request.
    await res.body?.cancel().catch(() => undefined);
    res = await send(stripReasoning(p.messages));
    if (res.ok) reasoningRejected.add(baseKey);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 400);
    if (res.status === 503) throw new Error('Qwen4 sta ancora caricando il modello (HTTP 503). Riprova tra poco.');
    throw new Error(`Errore HTTP ${res.status} dal server Qwen4: ${detail}`);
  }
  if (!res.body) throw new Error('Risposta vuota dal server Qwen4.');
  if (p.signal?.aborted) {
    void res.body.cancel().catch(() => undefined);
    throw abortError();
  }

  const startedAt = Date.now();
  const reader = res.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  p.signal?.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder('utf-8');
  const splitter = new StreamSplitter(true);
  const calls = new Map<number, WireToolCall>();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage: Usage | null = null;
  let timings: StreamResult['timings'] = null;
  let finishReason: string | null = null;
  let chunkCount = 0;
  let firstTokenAt = 0;
  let pendingText = '';
  let pendingReasoning = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastStatsAt = 0;

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pendingText && !pendingReasoning) return;
    const d: { text?: string; reasoning?: string } = {};
    if (pendingText) d.text = pendingText;
    if (pendingReasoning) d.reasoning = pendingReasoning;
    pendingText = '';
    pendingReasoning = '';
    p.onDelta?.(d);
  };
  const queue = (text: string, reason: string) => {
    if (!text && !reason) return;
    pendingText += text;
    pendingReasoning += reason;
    if (!flushTimer) flushTimer = setTimeout(flush, DELTA_THROTTLE_MS);
  };
  const liveTps = (): number => {
    const elapsed = (Date.now() - (firstTokenAt || startedAt)) / 1000;
    return elapsed > 0.05 ? chunkCount / elapsed : 0;
  };
  const maybeStats = () => {
    const now = Date.now();
    if (now - lastStatsAt < STATS_INTERVAL_MS) return;
    lastStatsAt = now;
    p.onStats?.({ tokPerSec: liveTps(), completionTokens: chunkCount });
  };

  const handleLine = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let json: SseChunk;
    try {
      json = JSON.parse(payload) as SseChunk;
    } catch {
      return;
    }
    if (json.usage) usage = json.usage;
    if (json.timings) timings = json.timings;
    const choice = json.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;
    if (delta.reasoning_content) {
      if (!firstTokenAt) firstTokenAt = Date.now();
      chunkCount++;
      reasoning += delta.reasoning_content;
      queue('', delta.reasoning_content);
    }
    if (delta.content) {
      if (!firstTokenAt) firstTokenAt = Date.now();
      chunkCount++;
      content += delta.content;
      const s = splitter.push(delta.content);
      queue(s.text, s.reasoning);
    }
    if (Array.isArray(delta.tool_calls)) {
      if (!firstTokenAt) firstTokenAt = Date.now();
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let entry = calls.get(idx);
        if (!entry) {
          entry = { id: tc.id || `call_${Date.now().toString(36)}_${idx}`, type: 'function', function: { name: '', arguments: '' } };
          calls.set(idx, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (tc.function?.arguments) {
          entry.function.arguments += tc.function.arguments;
          chunkCount++;
        }
      }
    }
    maybeStats();
  };

  try {
    for (;;) {
      if (p.signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    }
    if (p.signal?.aborted) throw abortError();
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
    const tail = splitter.flush();
    queue(tail.text, tail.reasoning);
  } catch (err) {
    if (p.signal?.aborted || (err as Error).name === 'AbortError') throw abortError();
    throw new LlmConnectionError(p.baseUrl);
  } finally {
    p.signal?.removeEventListener('abort', onAbort);
    if (p.signal?.aborted) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingText = '';
      pendingReasoning = '';
      await reader.cancel().catch(() => undefined);
    } else {
      flush();
    }
    try {
      reader.releaseLock();
    } catch {
      /* stream still locked by an in-flight read after abort */
    }
  }

  const u = usage as Usage | null;
  const t = timings as StreamResult['timings'];
  const completionTokens = u?.completion_tokens ?? chunkCount;
  const elapsed = Math.max(0.05, (Date.now() - (firstTokenAt || startedAt)) / 1000);
  const tokPerSec = t?.predicted_per_second ?? completionTokens / elapsed;
  p.onStats?.({ tokPerSec, completionTokens });

  return {
    content,
    reasoning,
    toolCalls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    usage: u,
    timings: t,
    tokPerSec,
    finishReason,
  };
}
