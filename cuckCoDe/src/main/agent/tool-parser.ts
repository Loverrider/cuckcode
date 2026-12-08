// Resilient tool-call parsing (pure): native tool_calls, <tool_call>{json}</tool_call>, Qwen XML form, JSON repair.
import { randomUUID } from 'node:crypto';
import type { WireToolCall } from './chat-types';

export interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  rawArguments: string;
  /** Italian error message when the arguments could not be parsed even after repair. */
  error: string | null;
}

/** Best-effort repair of JSON emitted by a small model. Returns text that is *more likely* to parse. */
export function repairJson(input: string): string {
  let s = input.trim();
  s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const start = s.search(/[{[]/);
  if (start > 0) s = s.slice(start);

  let out = '';
  let inStr = false;
  let esc = false;
  const stack: string[] = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === '\\') {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        inStr = false;
        out += ch;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        // dropped: "\r\n" becomes "\n"
      } else if (ch === '\t') {
        out += '\\t';
      } else if (ch < ' ') {
        out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      out += ch;
    } else if (ch === '}' || ch === ']') {
      out = out.replace(/,\s*$/, '');
      if (!stack.includes(ch)) continue; // stray closer
      while (stack[stack.length - 1] !== ch) out += stack.pop();
      stack.pop();
      out += ch;
      if (stack.length === 0) break; // ignore anything after the top-level value
    } else if (ch === ',') {
      const next = /^\s*(.)/.exec(s.slice(i + 1));
      if (!next || next[1] === '}' || next[1] === ']') continue; // trailing comma
      out += ch;
    } else {
      out += ch;
    }
  }
  if (inStr) out += '"';
  out = out.replace(/[,\s]+$/, '');
  if (/:\s*$/.test(out)) out += 'null';
  while (stack.length) out += stack.pop();
  return out;
}

export interface ArgsParse {
  args: Record<string, unknown>;
  error: string | null;
}

export function parseArguments(raw: string, tool: string): ArgsParse {
  const text = (raw ?? '').trim();
  if (text === '') return { args: {}, error: null };
  const invalid = (msg: string): ArgsParse => ({
    args: {},
    error: `Argomenti JSON non validi per ${tool}: ${msg}. Ripeti la chiamata con JSON valido.`,
  });
  let firstError = '';
  for (const candidate of [text, repairJson(text)]) {
    try {
      let value: unknown = JSON.parse(candidate);
      if (typeof value === 'string') value = JSON.parse(value); // double-encoded
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return { args: value as Record<string, unknown>, error: null };
      }
      return invalid('gli argomenti devono essere un oggetto JSON');
    } catch (err) {
      if (!firstError) firstError = (err as Error).message;
    }
  }
  return invalid(firstError || 'JSON non interpretabile');
}

function newId(index: number): string {
  return `call_${randomUUID().slice(0, 8)}_${index}`;
}

function fromParts(name: string, rawArguments: string, index: number): ParsedToolCall {
  const parsed = parseArguments(rawArguments, name);
  return { id: newId(index), name, args: parsed.args, rawArguments, error: parsed.error };
}

function parseXmlBlock(inner: string, index: number): ParsedToolCall | null {
  const fn = /<function=([^>\s]+)\s*>/.exec(inner);
  if (!fn) return null;
  const args: Record<string, unknown> = {};
  const rx = /<parameter=([^>\s]+)\s*>([\s\S]*?)<\/parameter>/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(inner)) !== null) {
    args[m[1]] = m[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  }
  return { id: newId(index), name: fn[1], args, rawArguments: JSON.stringify(args), error: null };
}

function parseJsonBlock(inner: string, index: number): ParsedToolCall | null {
  const body = inner.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  if (!body) return null;
  for (const candidate of [body, repairJson(body)]) {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && typeof obj.name === 'string') {
        const a = obj.arguments ?? obj.parameters ?? {};
        return fromParts(obj.name, typeof a === 'string' ? a : JSON.stringify(a), index);
      }
    } catch {
      /* try next candidate */
    }
  }
  // Whole block is not valid JSON: salvage the name and report the arguments error to the model.
  const nameMatch = /"name"\s*:\s*"([^"]+)"/.exec(body);
  if (!nameMatch) return null;
  const argMatch = /"(?:arguments|parameters)"\s*:\s*([\s\S]*)$/.exec(body);
  const rawArgs = argMatch ? argMatch[1].replace(/\}\s*$/, '').trim() : '';
  return fromParts(nameMatch[1], rawArgs, index);
}

export interface ExtractedCalls {
  calls: ParsedToolCall[];
  /** Text with every tool-call block removed. */
  cleanedText: string;
}

/** Extracts `<tool_call>` blocks (JSON or Qwen XML) from assistant text. */
export function extractTextToolCalls(text: string): ExtractedCalls {
  const calls: ParsedToolCall[] = [];
  let cleaned = text ?? '';
  if (!cleaned) return { calls, cleanedText: '' };

  if (cleaned.includes('<tool_call>')) {
    cleaned = cleaned.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g, (_all, inner: string) => {
      const trimmed = inner.trim();
      const call = trimmed.startsWith('<function=')
        ? parseXmlBlock(trimmed, calls.length)
        : parseJsonBlock(trimmed, calls.length) ?? parseXmlBlock(trimmed, calls.length);
      if (call) calls.push(call);
      return '';
    });
  }
  // Bare <function=...> blocks without the <tool_call> wrapper.
  if (cleaned.includes('<function=')) {
    cleaned = cleaned.replace(/<function=[^>]+>[\s\S]*?<\/function>/g, (block) => {
      const call = parseXmlBlock(block, calls.length);
      if (call) calls.push(call);
      return call ? '' : block;
    });
  }
  return { calls, cleanedText: cleaned.trim() };
}

/** Native tool_calls win; otherwise fall back to parsing the text. */
export function normalizeToolCalls(native: WireToolCall[] | undefined, text: string): ExtractedCalls {
  if (native && native.length > 0) {
    const calls = native.map((tc, i) => {
      const name = tc.function?.name ?? '';
      const parsed = parseArguments(tc.function?.arguments ?? '', name || 'tool');
      return {
        id: tc.id || newId(i),
        name,
        args: parsed.args,
        rawArguments: tc.function?.arguments ?? '',
        error: name ? parsed.error : 'Chiamata tool senza nome.',
      } satisfies ParsedToolCall;
    });
    return { calls, cleanedText: (text ?? '').trim() };
  }
  return extractTextToolCalls(text);
}

export function toWireToolCall(call: ParsedToolCall): WireToolCall {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.error ? call.rawArguments || '{}' : JSON.stringify(call.args) },
  };
}
