import { describe, expect, it } from 'vitest';
import {
  extractTextToolCalls,
  normalizeToolCalls,
  parseArguments,
  repairJson,
  toWireToolCall,
} from '../src/main/agent/tool-parser';

describe('repairJson', () => {
  const parses = (s: string) => JSON.parse(repairJson(s));

  it('leaves valid JSON semantically unchanged', () => {
    expect(parses('{"a":1,"b":[1,2],"c":{"d":"x"}}')).toEqual({ a: 1, b: [1, 2], c: { d: 'x' } });
  });
  it('strips markdown fences', () => {
    expect(parses('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parses('```\n{"a":1}\n```')).toEqual({ a: 1 });
  });
  it('removes trailing commas', () => {
    expect(parses('{"a":1,"b":[1,2,],}')).toEqual({ a: 1, b: [1, 2] });
  });
  it('escapes raw newlines and tabs inside strings', () => {
    expect(parses('{"content":"line1\nline2\tend"}')).toEqual({ content: 'line1\nline2\tend' });
    expect(parses('{"content":"a\r\nb"}')).toEqual({ content: 'a\nb' });
  });
  it('closes missing braces and brackets', () => {
    expect(parses('{"a":[1,2')).toEqual({ a: [1, 2] });
    expect(parses('{"a":{"b":"x"')).toEqual({ a: { b: 'x' } });
  });
  it('closes an unterminated string and a dangling key', () => {
    expect(parses('{"path":"a.txt","content":"hello')).toEqual({ path: 'a.txt', content: 'hello' });
    expect(parses('{"a":1,"b":')).toEqual({ a: 1, b: null });
  });
  it('drops prose before the object and garbage after it', () => {
    expect(parses('Ecco: {"a":1} fine')).toEqual({ a: 1 });
  });
  it('keeps escaped quotes intact', () => {
    expect(parses('{"s":"he said \\"hi\\"",}')).toEqual({ s: 'he said "hi"' });
  });
  it('cannot fix unquoted keys/values (reported as invalid by parseArguments)', () => {
    expect(() => JSON.parse(repairJson('{path: "a", content: hello}'))).toThrow();
  });
});

describe('parseArguments', () => {
  it('parses valid, empty and repairable arguments', () => {
    expect(parseArguments('{"path":"a"}', 'read_file')).toEqual({ args: { path: 'a' }, error: null });
    expect(parseArguments('', 'git_status')).toEqual({ args: {}, error: null });
    expect(parseArguments('{"path":"a",}', 'read_file').args).toEqual({ path: 'a' });
  });
  it('handles double-encoded JSON', () => {
    expect(parseArguments(JSON.stringify('{"path":"a"}'), 'read_file').args).toEqual({ path: 'a' });
  });
  it('returns the Italian error message for unrepairable input', () => {
    const r = parseArguments('{path: "a", content: hello}', 'write_file');
    expect(r.error).toMatch(/^Argomenti JSON non validi per write_file: .+\. Ripeti la chiamata con JSON valido\.$/);
    expect(r.args).toEqual({});
  });
  it('rejects non-object JSON', () => {
    expect(parseArguments('[1,2]', 'x').error).toMatch(/oggetto JSON/);
  });
});

describe('extractTextToolCalls', () => {
  it('extracts the JSON <tool_call> form and cleans the text', () => {
    const r = extractTextToolCalls('Creo il file.\n<tool_call>{"name":"write_file","arguments":{"path":"a.txt","content":"x"}}</tool_call>\nFine.');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ name: 'write_file', args: { path: 'a.txt', content: 'x' }, error: null });
    expect(r.cleanedText).toBe('Creo il file.\n\nFine.');
    expect(r.cleanedText).not.toContain('tool_call');
  });

  it('accepts string arguments and "parameters" alias', () => {
    const a = extractTextToolCalls('<tool_call>{"name":"read_file","arguments":"{\\"path\\":\\"a\\"}"}</tool_call>');
    expect(a.calls[0].args).toEqual({ path: 'a' });
    const b = extractTextToolCalls('<tool_call>{"name":"read_file","parameters":{"path":"b"}}</tool_call>');
    expect(b.calls[0].args).toEqual({ path: 'b' });
  });

  it('extracts the Qwen XML form with multi-line values', () => {
    const text =
      '<tool_call>\n<function=write_file>\n<parameter=path>\nsrc/a.ts\n</parameter>\n<parameter=content>\nline1\nline2\n</parameter>\n</function>\n</tool_call>';
    const r = extractTextToolCalls(text);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].name).toBe('write_file');
    expect(r.calls[0].args).toEqual({ path: 'src/a.ts', content: 'line1\nline2' });
    expect(r.cleanedText).toBe('');
  });

  it('extracts several blocks in order, mixing both forms', () => {
    const text =
      '<tool_call>{"name":"list_dir","arguments":{}}</tool_call>x<tool_call><function=read_file><parameter=path>a</parameter></function></tool_call>';
    const r = extractTextToolCalls(text);
    expect(r.calls.map((c) => c.name)).toEqual(['list_dir', 'read_file']);
    expect(r.cleanedText).toBe('x');
    expect(new Set(r.calls.map((c) => c.id)).size).toBe(2);
  });

  it('repairs a JSON block with trailing comma / raw newline', () => {
    const r = extractTextToolCalls('<tool_call>{"name":"write_file","arguments":{"path":"a","content":"l1\nl2",}}</tool_call>');
    expect(r.calls[0].error).toBeNull();
    expect(r.calls[0].args).toEqual({ path: 'a', content: 'l1\nl2' });
  });

  it('handles a block truncated by max_tokens (no closing tag)', () => {
    const r = extractTextToolCalls('ok <tool_call>{"name":"read_file","arguments":{"path":"a"');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].args).toEqual({ path: 'a' });
    expect(r.cleanedText).toBe('ok');
  });

  it('keeps the tool name and reports an arguments error when the JSON is hopeless', () => {
    const r = extractTextToolCalls('<tool_call>{"name":"write_file","arguments":{path: "a", content: hello}}</tool_call>');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].name).toBe('write_file');
    expect(r.calls[0].error).toMatch(/Argomenti JSON non validi per write_file/);
  });

  it('returns nothing for plain text', () => {
    expect(extractTextToolCalls('solo testo')).toEqual({ calls: [], cleanedText: 'solo testo' });
    expect(extractTextToolCalls('')).toEqual({ calls: [], cleanedText: '' });
  });
});

describe('normalizeToolCalls', () => {
  it('prefers native tool_calls and leaves the text alone', () => {
    const r = normalizeToolCalls(
      [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }],
      'testo <tool_call>{"name":"x","arguments":{}}</tool_call>',
    );
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ id: 'c1', name: 'read_file', args: { path: 'a' }, error: null });
  });

  it('flags native calls with invalid arguments or without a name', () => {
    const r = normalizeToolCalls(
      [
        { id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{path: "a"}' } },
        { id: 'c2', type: 'function', function: { name: '', arguments: '{}' } },
      ],
      '',
    );
    expect(r.calls[0].error).toMatch(/Argomenti JSON non validi/);
    expect(r.calls[1].error).toMatch(/senza nome/);
  });

  it('falls back to text parsing when there are no native calls', () => {
    const r = normalizeToolCalls([], '<tool_call>{"name":"list_dir","arguments":{"path":"."}}</tool_call>');
    expect(r.calls[0].name).toBe('list_dir');
  });

  it('toWireToolCall serializes parsed arguments', () => {
    const r = normalizeToolCalls([], '<tool_call>{"name":"list_dir","arguments":{"path":"."}}</tool_call>');
    const wire = toWireToolCall(r.calls[0]);
    expect(wire.type).toBe('function');
    expect(JSON.parse(wire.function.arguments)).toEqual({ path: '.' });
  });
});
