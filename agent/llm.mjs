import { c } from './ui.mjs';
import { getSamplingParams } from './config.mjs';

export async function checkServerHealth(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => ({}));
    return { ok: data.status === 'ok' || res.ok, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function getServerProps(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/props`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function estimateTokens(messages) {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    chars += 24;
  }
  return Math.ceil(chars / 3.6);
}

/**
 * Fallback parser if the model outputs <tool_call>{"name":...,"arguments":...}</tool_call>
 * in plain text instead of OpenAI structured tool_calls.
 */
export function parseFallbackToolCalls(text) {
  if (!text || !text.includes('<tool_call>')) return [];
  const calls = [];
  const rx = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let m;
  let idx = 0;
  while ((m = rx.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed && parsed.name) {
        calls.push({
          id: `call_fallback_${Date.now()}_${idx++}`,
          type: 'function',
          function: {
            name: parsed.name,
            arguments:
              typeof parsed.arguments === 'string'
                ? parsed.arguments
                : JSON.stringify(parsed.arguments || {}),
          },
        });
      }
    } catch {}
  }
  return calls;
}

export async function streamChat({
  config,
  messages,
  tools,
  thinkingEnabled,
  signal,
  streamToStdout = true,
}) {
  const sampling = getSamplingParams(thinkingEnabled);
  const body = {
    model: config.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: sampling.temperature,
    top_p: sampling.top_p,
    top_k: sampling.top_k,
    max_tokens: sampling.max_tokens,
    chat_template_kwargs: sampling.chat_template_kwargs,
  };
  if (sampling.min_p !== undefined) body.min_p = sampling.min_p;
  if (sampling.presence_penalty !== undefined) body.presence_penalty = sampling.presence_penalty;
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const startedAt = Date.now();
  const res = await fetch(`${config.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} dal server Qwen4: ${errText.slice(0, 400)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let reasoning = '';
  let inReasoning = false;
  let printedHeader = false;
  const toolCallsMap = new Map();
  let usage = null;
  let timings = null;
  let finishReason = null;
  let tokenChunks = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!rawLine || !rawLine.startsWith('data:')) continue;
      const payload = rawLine.slice(5).trim();
      if (payload === '[DONE]') continue;

      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }

      if (json.usage) usage = json.usage;
      if (json.timings) timings = json.timings;

      const choice = json.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};

      if (delta.reasoning_content) {
        reasoning += delta.reasoning_content;
        tokenChunks++;
        if (streamToStdout) {
          if (!inReasoning) {
            process.stdout.write(`\n${c.gray('💭 ')}`);
            inReasoning = true;
          }
          process.stdout.write(c.gray(delta.reasoning_content));
        }
      }

      if (delta.content) {
        content += delta.content;
        tokenChunks++;
        if (streamToStdout) {
          if (inReasoning) {
            process.stdout.write('\n\n');
            inReasoning = false;
          }
          if (!printedHeader) {
            printedHeader = true;
          }
          process.stdout.write(delta.content);
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolCallsMap.has(idx)) {
            toolCallsMap.set(idx, {
              id: tc.id || `call_${Date.now()}_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' },
            });
          }
          const entry = toolCallsMap.get(idx);
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.function.name += tc.function.name;
          if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
        }
      }
    }
  }

  if (streamToStdout && (printedHeader || inReasoning)) {
    process.stdout.write('\n');
  }

  let toolCalls = [...toolCallsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  if (toolCalls.length === 0 && content.includes('<tool_call>')) {
    const fb = parseFallbackToolCalls(content);
    if (fb.length > 0) {
      toolCalls = fb;
      content = content.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim();
    }
  }

  const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
  const completionTokens = usage?.completion_tokens || tokenChunks;
  const tokPerSec = timings?.predicted_per_second || completionTokens / elapsedSec;

  return {
    content,
    reasoning,
    finishReason,
    toolCalls,
    usage,
    timings,
    tokPerSec,
    elapsedSec,
  };
}
