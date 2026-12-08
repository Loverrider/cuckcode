// Chiamata non-streaming a llama-server (thinking OFF). Mai tool nel body.
import { DEFAULT_CONFIG, getSamplingParams } from '../../agent/config.mjs';

export class LlmError extends Error {
  constructor(message, { aborted = false } = {}) {
    super(message);
    this.name = 'LlmError';
    this.aborted = aborted;
  }
}

export function stripThink(text) {
  let out = String(text ?? '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const close = out.toLowerCase().lastIndexOf('</think>');
  if (close !== -1) out = out.slice(close + '</think>'.length);
  out = out.replace(/<think>[\s\S]*$/i, '');
  return out.trim();
}

export async function callChat({ llamaUrl, fetchFn = fetch, messages, params = {}, timeoutMs = 240000, signal }) {
  const url = `${String(llamaUrl).replace(/\/+$/, '')}/v1/chat/completions`;
  const body = {
    model: DEFAULT_CONFIG.model,
    messages,
    stream: false,
    chat_template_kwargs: getSamplingParams(false).chat_template_kwargs,
    ...params,
  };
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  let res;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEFAULT_CONFIG.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
  } catch (err) {
    throw new LlmError(`llama non raggiungibile: ${err?.message || err}`, { aborted: Boolean(signal?.aborted) });
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new LlmError(`llama HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new LlmError('risposta llama non JSON');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new LlmError('risposta llama senza contenuto');
  return stripThink(content);
}
