// Regression tests for free nCtx token budgets, streaming loop guard, and truncation/loop recovery.
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTruncationRecoveryPrompt, detectTruncatedTool, findApiIndexForUserPrompt } from '../src/main/agent/agent-runner';
import { buildSampling } from '../src/main/agent/sampling';
import { REASONING_CAP_CHARS, StreamLoopGuard } from '../src/main/agent/stream-loop-guard';
import { createHarness, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const harnesses: Harness[] = [];
const mocks: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  while (mocks.length) await mocks.pop()?.close();
});

function setup(mock: MockLlama): Harness {
  const h = createHarness(mock);
  h.nCtx.value = 65536;
  harnesses.push(h);
  return h;
}

/** SSE mock that emits multiple deltas sequentially (needed to test mid-stream loop cancellation). */
async function startChunkedLoopMock(
  handler: (req: MockLlama['requests'][number], callIndex: number) => {
    reasoningChunks?: string[];
    text?: string;
    toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  },
): Promise<MockLlama> {
  const requests: MockLlama['requests'] = [];
  let idx = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockLlama['requests'][number];
    requests.push(body);
    const n = idx++;
    const step = handler(body, n);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: `chunked-${n}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    send({ role: 'assistant', content: '' });
    if (step.reasoningChunks) {
      for (const rc of step.reasoningChunks) {
        if (res.writableEnded || res.destroyed) return;
        send({ reasoning_content: rc });
      }
    }
    if (step.text) send({ content: step.text });
    (step.toolCalls ?? []).forEach((tc, i) =>
      send({ tool_calls: [{ index: i, id: `call_${n}_${i}`, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] }),
    );
    if (!res.writableEnded && !res.destroyed) {
      send({}, step.toolCalls?.length ? 'tool_calls' : 'stop');
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('free nCtx budget + truncation recovery', () => {
  it('sends the full free nCtx window on normal steps and keeps it on retry with thinking disabled', async () => {
    const mock = await startScriptedMock((req, i) => {
      if (i === 0) {
        return { reasoning: 'Deep analysis of SMBIOS structures... '.repeat(20), finish: 'length' };
      }
      if (i === 1) {
        // Must have full free context window (> 50k on 65k nCtx), never collapsed to 3072/4096/8192.
        if ((req.max_tokens ?? 0) < 50_000) {
          return { toolCalls: [{ name: 'write_file', args: { path: 'src/driver.c', content: '/* partial */' } }], finish: 'length' };
        }
        return { toolCalls: [{ name: 'write_file', args: { path: 'src/driver.c', content: 'int main(void) { return 0; }\n' } }] };
      }
      if (i === 2) {
        return { toolCalls: [{ name: 'run_command', args: { command: 'Write-Output OK' } }] };
      }
      return { text: 'Driver creato e verificato.' };
    });
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('scrivi src/driver.c e verificalo');

    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('src/driver.c')).toContain('int main');
    expect(mock.requests[0].max_tokens).toBeGreaterThan(50_000);
    expect(mock.requests[1].chat_template_kwargs?.enable_thinking).toBe(false);
    expect(mock.requests[1].max_tokens).toBeGreaterThan(50_000);
    expect(String(mock.requests[1].messages.at(-1)?.content ?? '')).toMatch(/ragionamento interno/i);
  });

  it('truncated write_file names tool and path in recovery prompt and succeeds on retry', async () => {
    const mock = await startScriptedMock((_req, i) => {
      if (i === 0) {
        return {
          toolCalls: [{ name: 'write_file', args: { path: 'src/driver/device_driver.c', content: '/* partial */' } }],
          finish: 'length',
        };
      }
      if (i === 1) {
        return {
          toolCalls: [{ name: 'write_file', args: { path: 'src/driver/device_driver.c', content: 'int driver_init(void) { return 0; }\n' } }],
        };
      }
      if (i === 2) {
        return { toolCalls: [{ name: 'run_command', args: { command: 'Write-Output OK' } }] };
      }
      return { text: 'Completato.' };
    });
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('crea src/driver/device_driver.c');

    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('src/driver/device_driver.c')).toContain('driver_init');
    expect(mock.requests[1].chat_template_kwargs?.enable_thinking).toBe(false);
    expect(mock.requests[1].max_tokens).toBeGreaterThan(50_000);
    const recovery = String(mock.requests[1].messages.at(-1)?.content ?? '');
    expect(recovery).toContain('write_file');
    expect(recovery).toContain('src/driver/device_driver.c');
    expect(recovery).toMatch(/edit_file/i);
  });

  it('aborts a genuine reasoning loop mid-stream, disables thinking on retry, and completes the turn', async () => {
    const stuckPhrase = 'Wait, let me double check the SMBIOS Type 0 offset table layout again before writing code. ';
    const mock = await startChunkedLoopMock((_req, i) => {
      if (i === 0) {
        // Repeats the exact same 90-char sentence 8 times -> triggers StreamLoopGuard on reasoning.
        return { reasoningChunks: Array.from({ length: 8 }, () => stuckPhrase) };
      }
      if (i === 1) {
        return { toolCalls: [{ name: 'write_file', args: { path: 'ok.txt', content: 'recovered' } }] };
      }
      return { text: 'Completato dopo recovery dal loop.' };
    });
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('crea ok.txt');

    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('ok.txt')).toBe('recovered');
    expect(mock.requests[1].chat_template_kwargs?.enable_thinking).toBe(false);
    expect(String(mock.requests[1].messages.at(-1)?.content ?? '')).toMatch(/loop ripetitivo/i);
    // Strict alternation with non-empty assistant marker and zero looping reasoning echoed back.
    const retryMsgs = mock.requests[1].messages;
    expect(retryMsgs.at(-2)?.role).toBe('assistant');
    expect(String(retryMsgs.at(-2)?.content ?? '')).toMatch(/Ragionamento interrotto per loop ripetitivo/);
    expect((retryMsgs.at(-2) as { reasoning_content?: string } | undefined)?.reasoning_content).toBeUndefined();
  });

  it('aborts a paraphrased circular reasoning loop mid-stream, disables thinking on retry, and completes cleanly', async () => {
    const topics = [
      'scheduler', 'memory', 'registry', 'network', 'filesystem', 'security', 'power', 'plugplay', 'storage', 'graphics',
      'audio', 'usb', 'pci', 'acpi', 'timer', 'interrupt', 'dpc', 'apc', 'mutex', 'semaphore', 'spinlock', 'workitem',
      'section', 'object', 'handle', 'process', 'thread', 'token', 'sid', 'acl', 'minifilter', 'fltmgr', 'ndis', 'wsk',
      'wfp', 'tdi', 'kmdf', 'umdf', 'hid', 'serial', 'scsi', 'nvme',
    ];
    const uniquePrefix = topics.map(
      (t, i) => `Module ${i} (${t}): validating ${t} initialization sequence, teardown cleanup, and diagnostics for subsystem ${t}_v${i}.\n\n`,
    );
    const paraphrasedLoop = [
      'Wait, maybe offset 0x08 in SMBIOS Type 1 is the serial number string index. Let me check if Manufacturer is 0x04 and Product is 0x05 and Version is 0x06, then Serial is 0x07, not 0x08.\n\n',
      'Actually no, for Type 2 BaseBoard the offset 0x0C might hold the serial string index instead of 0x07. Let me double check the BaseBoard fields order from the SMBIOS table.\n\n',
      'Hold on, let me recheck offset 0x08 in SMBIOS Type 1 — is the serial number string index at 0x07 or 0x08? Manufacturer is 0x04, Product is 0x05, Version is 0x06, so Serial should be 0x07, not 0x08.\n\n',
      'Wait no, looking at Type 2 BaseBoard again, offset 0x0C could hold the serial string index rather than 0x07. Let me re-verify the BaseBoard fields order from the SMBIOS table.\n\n',
      'Wait a minute, rechecking offset 0x08 in SMBIOS Type 1 again: Manufacturer at 0x04, Product at 0x05, Version at 0x06 means Serial number string index is 0x07, not 0x08, right?\n\n',
      'Actually wait, for Type 2 BaseBoard maybe offset 0x0C holds the serial string index instead of 0x07. Let me check the BaseBoard fields order from the SMBIOS table once more.\n\n',
      'Hmm, let me recheck offset 0x08 in SMBIOS Type 1 once more: if Manufacturer is 0x04, Product is 0x05, Version is 0x06, then Serial number string index is 0x07, not 0x08.\n\n',
      'Actually no, going back to Type 2 BaseBoard, offset 0x0C could hold the serial string index instead of 0x07. Let me recheck the BaseBoard fields order from the SMBIOS table.\n\n',
    ];
    const mock = await startChunkedLoopMock((_req, i) => {
      if (i === 0) return { reasoningChunks: [...uniquePrefix, ...paraphrasedLoop] };
      if (i === 1) return { toolCalls: [{ name: 'write_file', args: { path: 'fuzzy.txt', content: 'fuzzy-ok' } }] };
      return { text: 'Completato dopo loop parafrasato.' };
    });
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('crea fuzzy.txt');

    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('fuzzy.txt')).toBe('fuzzy-ok');
    expect(mock.requests[1].chat_template_kwargs?.enable_thinking).toBe(false);
    const retryMsgs = mock.requests[1].messages;
    expect(retryMsgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(String(retryMsgs.at(-2)?.content ?? '')).toContain('Ragionamento interrotto per loop ripetitivo');
    expect(String(retryMsgs.at(-1)?.content ?? '')).toMatch(/loop ripetitivo/i);
  });

  it('aborts runaway non-repeating reasoning at REASONING_CAP_CHARS, preserves a bounded tail excerpt, and recovers', async () => {
    const words = [
      'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
      'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango',
      'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu', 'amber', 'basalt', 'cedar', 'drift',
    ];
    const uniqueChunks: string[] = [];
    let total = 0;
    for (let i = 0; total < REASONING_CAP_CHARS + 2048; i++) {
      const w1 = words[i % words.length];
      const w2 = words[(i * 7 + 3) % words.length];
      const w3 = words[(i * 13 + 5) % words.length];
      const chunk = `Analysis #${i} (${w1}_${i}/${w2}_${i * 3}): verifying unique invariant ${w3}_${i * 5} at slot 0x${(i * 16).toString(16)} with distinct constraint ${i * 17}.\n\n`;
      uniqueChunks.push(chunk);
      total += chunk.length;
    }
    const mock = await startChunkedLoopMock((_req, i) => {
      if (i === 0) return { reasoningChunks: uniqueChunks };
      if (i === 1) return { toolCalls: [{ name: 'write_file', args: { path: 'capped.txt', content: 'cap-ok' } }] };
      return { text: 'Completato dopo limite ragionamento.' };
    });
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('crea capped.txt');

    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('capped.txt')).toBe('cap-ok');
    expect(mock.requests[1].chat_template_kwargs?.enable_thinking).toBe(false);
    const retryMsgs = mock.requests[1].messages;
    expect(retryMsgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    const asstContent = String(retryMsgs.at(-2)?.content ?? '');
    expect(asstContent).toContain('limite di sicurezza');
    expect(asstContent.length).toBeLessThan(1300);
    expect(String(retryMsgs.at(-1)?.content ?? '')).toMatch(/Hai ragionato a lungo.*disattivato/s);
  });

  it('stops safely after 3 consecutive streaming loops', async () => {
    const stuckPhrase = 'Actually wait, let me reconsider this exact same offset calculation once more right now. ';
    const mock = await startChunkedLoopMock(() => ({
      reasoningChunks: Array.from({ length: 8 }, () => stuckPhrase),
    }));
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('fai qualcosa');

    expect(mock.requests).toHaveLength(3);
    expect(h.messages().at(-1)).toMatchObject({
      kind: 'system',
      level: 'error',
      text: expect.stringContaining('loop'),
    });
  });

  it('still stops safely after 3 consecutive empty length truncations', async () => {
    const mock: ScriptedMock = await startScriptedMock(() => ({ reasoning: 'short', finish: 'length' }));
    mocks.push(mock);

    const h = setup(mock);
    await h.runner.submit('fai qualcosa');

    expect(mock.requests).toHaveLength(3);
    expect(h.messages().at(-1)).toMatchObject({
      kind: 'system',
      level: 'error',
      text: expect.stringContaining('esaurisce i token'),
    });
  });
});

describe('StreamLoopGuard (pure) — catches real loops with zero false positives', () => {
  it('detects exact cyclic repetition in reasoning, content, and tool_calls', () => {
    const gReason = new StreamLoopGuard();
    const phrase = 'Wait, let me verify the exact structure offset for Type 1 again. ';
    let hit = null;
    for (let i = 0; i < 6 && !hit; i++) hit = gReason.push('reasoning', phrase);
    expect(hit).toEqual({ channel: 'reasoning', reason: 'tail-cycle' });

    const gTool = new StreamLoopGuard();
    const argLoop = '    status = ZwDeviceIoControlFile(handle, NULL, NULL, NULL, &iosb, code, buf, len, buf, len);\n';
    let toolHit = null;
    for (let i = 0; i < 8 && !toolHit; i++) toolHit = gTool.push('tool_calls', argLoop);
    expect(toolHit).toEqual({ channel: 'tool_calls', reason: 'tail-cycle' });
  });

  it('detects long multi-paragraph reasoning cycles (e.g. ~2.5 KB repeating block like SMBIOS spec loop)', () => {
    const g = new StreamLoopGuard();
    const intro = 'The search results were garbage. Let me reconstruct the SMBIOS Type 1 layout from memory.\n\n';
    const bigCycleBlock =
      "OK, I'll take a completely different, robust approach that avoids needing exact offsets: **parse the strings**. " +
      'SMBIOS structures contain embedded strings; but serial detection still needs offsets.\n\n' +
      'Alternative robust approach: instead of patching SMBIOS raw bytes, note that most anti-cheats read SMBIOS via WMI ' +
      '(Win32_BaseBoard.SerialNumber) or via direct RSMB parsing. Since we hook NtQuerySystemInformation for RSMB, we patch the raw bytes.\n\n' +
      'Actually, the cleanest robust approach: use known offsets from the spec. Let me commit to what I believe is correct:\n' +
      '**Type 1 (BIOS Information):**\n- 04h: Manufacturer (String, 20)\n- 18h: Version (String, 16)\n- 28h: Release Date (4 bytes)\n- 2Ch: (reserved? no)\n\n' +
      "Argh. OK — I'll recall from the actual spec text I've read:\n" +
      '"SMBIOS Structure Type 1: BIOS Information\n00h Type\n01h Length\n02h Handle\n04h Manufacturer (String, max 20)\n18h BIOS Version (String, max 16)\n28h Release Date (4 bytes)"\n\n' +
      'Enough, let me recall the Type 1 serial offset from known code:\n```c\nif (type == 1) {\n  char* serial = (char*)(((char*)structure) + 0x19);\n}\n```\n' +
      'Hmm, 0x19 doesn\'t fit. Actually, I now recall the real spec! Offset 2Ch: (nothing) — hmm.\n\n';

    expect(bigCycleBlock.length).toBeGreaterThan(1000);
    const stream = intro + bigCycleBlock.repeat(5);
    let hit = null;
    let at = 0;
    for (let i = 0; i < stream.length && !hit; i += 24) {
      hit = g.push('reasoning', stream.slice(i, i + 24));
      if (hit) at = i + 24;
    }
    expect(hit).toEqual({ channel: 'reasoning', reason: 'tail-cycle' });
    // Must abort immediately once the 2nd full copy completes, well before 3 copies.
    expect(at).toBeLessThan(intro.length + bigCycleBlock.length * 2 + 256);
  });

  it('detects circular hesitation stall in long reasoning (> 8000 chars)', () => {
    const g = new StreamLoopGuard();
    // 8500 chars of unique planning first
    for (let i = 0; i < 120; i++) {
      expect(g.push('reasoning', `Step ${i}: analyzing register layout for subsystem variant #${i} and verifying alignment.\n`)).toBeNull();
    }
    // Then circular hesitation repeating the same question interspersed with small variations
    let hit = null;
    for (let i = 0; i < 7 && !hit; i++) {
      hit = g.push(
        'reasoning',
        `Hmm, variation ${i} might work too.\nWait, let me double check whether SMBIOS Type 0 serial comes from Type 1 instead.\n`,
      );
    }
    expect(hit).toEqual({ channel: 'reasoning', reason: 'reasoning-stall' });
  });

  it('never false-positives on long legitimate code, switch/case tables, separators, or long unique reasoning', () => {
    const g = new StreamLoopGuard();
    // 1. Long repetitive-looking C switch/case table (40 distinct IOCTL cases)
    for (let i = 0; i < 40; i++) {
      const code = `case IOCTL_HANDLER_${i}: { status = HandleIoctl_${i}(irp, stack, buffer, length); break; }\n`;
      expect(g.push('tool_calls', code)).toBeNull();
    }
    // 2. Decorative separator lines / repeated braces (non-alnum)
    expect(g.push('content', '// =====================================================================\n'.repeat(10))).toBeNull();
    expect(g.push('tool_calls', '        }\n'.repeat(20))).toBeNull();

    // 3. 16,000 chars of legitimate dense technical reasoning
    for (let i = 0; i < 200; i++) {
      const thought = `Checking WDK header #${i}: structure S_${i} at offset 0x${(i * 8).toString(16)} needs RtlCopyMemory and IRQL <= DISPATCH_LEVEL.\n`;
      expect(g.push('reasoning', thought)).toBeNull();
    }
  });

  it('catches paraphrased / fuzzy circular reasoning loops (English A/B, A/B/C, single-paragraph, and Italian)', () => {
    const topics = [
      'scheduler', 'memory', 'registry', 'network', 'filesystem', 'security', 'power', 'plugplay', 'storage', 'graphics',
      'audio', 'usb', 'pci', 'acpi', 'timer', 'interrupt', 'dpc', 'apc', 'mutex', 'semaphore', 'spinlock', 'workitem',
      'section', 'object', 'handle', 'process', 'thread', 'token', 'sid', 'acl', 'minifilter', 'fltmgr', 'ndis', 'wsk',
      'wfp', 'tdi', 'kmdf', 'umdf', 'hid', 'serial', 'scsi', 'nvme',
    ];
    const setupText = topics
      .map((t, i) => `Module ${i} (${t}): validating ${t} initialization sequence, teardown cleanup, and error path diagnostics for subsystem ${t}_v${i}.\n\n`)
      .join('');

    const feed = (stream: string) => {
      const g = new StreamLoopGuard();
      let hit = null;
      for (let i = 0; i < stream.length && !hit; i += 48) {
        hit = g.push('reasoning', stream.slice(i, i + 48));
      }
      return hit;
    };

    // 1. Alternating A/B paraphrased doubt
    const abParaphrase =
      setupText +
      [
        'Wait, maybe offset 0x08 in SMBIOS Type 1 is the serial number string index. Let me check if Manufacturer is 0x04 and Product is 0x05 and Version is 0x06, then Serial is 0x07, not 0x08.\n\n',
        'Actually no, for Type 2 BaseBoard the offset 0x0C might hold the serial string index instead of 0x07. Let me double check the BaseBoard fields order from the SMBIOS table.\n\n',
        'Hold on, let me recheck offset 0x08 in SMBIOS Type 1 — is the serial number string index at 0x07 or 0x08? Manufacturer is 0x04, Product is 0x05, Version is 0x06, so Serial should be 0x07, not 0x08.\n\n',
        'Wait no, looking at Type 2 BaseBoard again, offset 0x0C could hold the serial string index rather than 0x07. Let me re-verify the BaseBoard fields order from the SMBIOS table.\n\n',
        'Wait a minute, rechecking offset 0x08 in SMBIOS Type 1 again: Manufacturer at 0x04, Product at 0x05, Version at 0x06 means Serial number string index is 0x07, not 0x08, right?\n\n',
        'Actually wait, for Type 2 BaseBoard maybe offset 0x0C holds the serial string index instead of 0x07. Let me check the BaseBoard fields order from the SMBIOS table once more.\n\n',
        'Hmm, let me recheck offset 0x08 in SMBIOS Type 1 once more: if Manufacturer is 0x04, Product is 0x05, Version is 0x06, then Serial number string index is 0x07, not 0x08.\n\n',
        'Actually wait, going back to Type 2 BaseBoard, offset 0x0C could be the serial string index instead of 0x07. Let me verify the BaseBoard fields order from the SMBIOS table again.\n\n',
      ].join('');
    expect(feed(abParaphrase)).toEqual({ channel: 'reasoning', reason: 'reasoning-fuzzy-loop' });

    // 2. Alternating A/B/C paraphrased oscillation
    const abcParaphrase =
      setupText +
      [
        'Wait, maybe the ACPI table pointer is mapped at physical address 0xE0000 and we need MmMapIoSpace to scan for RSDP.\n\n',
        'Actually no, on UEFI systems RSDP is NOT in legacy BIOS memory 0xE0000; it lives in EFI_SYSTEM_TABLE configuration tables.\n\n',
        'Hold on, what if we call AuxKlibGetSystemFirmwareTable with RSMB signature instead of scanning physical memory directly?\n\n',
        'Wait again, maybe the ACPI table pointer really is mapped at physical address 0xE0000 and MmMapIoSpace can scan for RSDP.\n\n',
        'No wait, on UEFI systems RSDP is NOT in legacy BIOS memory 0xE0000; it lives inside EFI_SYSTEM_TABLE configuration tables.\n\n',
        'Hmm, what if we call AuxKlibGetSystemFirmwareTable with the RSMB signature instead of scanning physical memory directly?\n\n',
        'Wait a second, maybe the ACPI table pointer is mapped at physical address 0xE0000 and we use MmMapIoSpace to scan for RSDP.\n\n',
        'Actually no, on UEFI systems RSDP is not in legacy BIOS memory 0xE0000; it lives in EFI_SYSTEM_TABLE configuration tables.\n\n',
        'Hold on, what if we call AuxKlibGetSystemFirmwareTable with RSMB signature instead of scanning physical memory directly again?\n\n',
        'Wait, maybe the ACPI table pointer is mapped at physical address 0xE0000 so we need MmMapIoSpace to scan for RSDP.\n\n',
        'No wait, on UEFI systems RSDP is not in legacy BIOS memory 0xE0000; it lives in EFI_SYSTEM_TABLE configuration tables.\n\n',
      ].join('');
    expect(feed(abcParaphrase)).toEqual({ channel: 'reasoning', reason: 'reasoning-fuzzy-loop' });

    // 3. Continuous single-paragraph paraphrased loop (no blank lines, zero exact repeated sentences)
    const singleParaLoop =
      setupText +
      [
        'Wait, maybe offset 0x08 in SMBIOS Type 1 is the serial number string index, or could it be offset 0x07 instead? I should inspect the structure layout before coding. ',
        'Actually no, maybe offset 0x0C in SMBIOS Type 2 BaseBoard holds the serial number string index rather than 0x07. I ought to rethink the header byte offsets. ',
        'Hold on, let me recheck offset 0x08 in SMBIOS Type 1 — maybe it really is the serial number string index, or is it 0x07? Let me double check the structure bytes. ',
        'Actually no, perhaps offset 0x0C in SMBIOS Type 2 BaseBoard holds the serial number string index instead of 0x07. Let me re-verify the baseboard header order. ',
        'Wait again, let me recheck offset 0x08 in SMBIOS Type 1 — could it be the serial number string index, or offset 0x07? Better review the structure field offsets. ',
        'Actually no, looking again at offset 0x0C in SMBIOS Type 2 BaseBoard, maybe it is the serial number string index rather than 0x07. Better review the baseboard header bytes. ',
        'Wait, let me recheck offset 0x08 in SMBIOS Type 1 once more — maybe it really is the serial number string index, or offset 0x07? Need to confirm the structure layout first. ',
        'Actually no, going back to offset 0x0C in SMBIOS Type 2 BaseBoard, perhaps it is the serial number string index instead of 0x07. Need to verify the baseboard header layout. ',
        'Wait a second, let me check offset 0x08 in SMBIOS Type 1 again — maybe it is the serial number string index, or 0x07? Let me inspect the SMBIOS field layout. ',
        'No hold on, thinking about offset 0x0C in SMBIOS Type 2 BaseBoard once more, maybe it really holds the serial number string index rather than 0x07. Let me review baseboard bytes. ',
        'Wait, could offset 0x08 in SMBIOS Type 1 really be the serial number string index, or is it 0x07? Let me confirm the Type 1 structure offset map. ',
        'Actually wait, maybe offset 0x0C in SMBIOS Type 2 BaseBoard holds the serial number string index instead of 0x07. Let me check the Type 2 header map. ',
        'Hmm, let me recheck offset 0x08 in SMBIOS Type 1 — is it the serial number string index or 0x07? I must double check the Type 1 offsets carefully. ',
        'Actually no, offset 0x0C in SMBIOS Type 2 BaseBoard might hold the serial number string index rather than 0x07. I must double check the Type 2 offsets. ',
        'Wait again, offset 0x08 in SMBIOS Type 1 could be the serial number string index, or 0x07. Let me verify Type 1 field alignment once more. ',
        'No wait, offset 0x0C in SMBIOS Type 2 BaseBoard probably holds the serial number string index instead of 0x07. Let me verify Type 2 field alignment. ',
        'Wait, maybe offset 0x08 in SMBIOS Type 1 is the serial number string index, or 0x07? Better recheck Type 1 structure alignment now. ',
        'Actually no, offset 0x0C in SMBIOS Type 2 BaseBoard holds the serial number string index rather than 0x07. Better recheck Type 2 structure alignment now. ',
      ].join('');
    expect(feed(singleParaLoop)).toEqual({ channel: 'reasoning', reason: 'reasoning-fuzzy-loop' });

    // 4. Italian paraphrased circular doubt
    const itParaphrase =
      setupText +
      [
        'Aspetta, forse l’offset 0x08 nella struttura SMBIOS Tipo 1 contiene l’indice stringa del numero seriale, oppure è 0x07? Devo ricontrollare lo schema dei campi prima di scrivere il codice.\n\n',
        'In realtà no, guardando la scheda madre SMBIOS Tipo 2 forse è l’offset 0x0C a contenere l’indice del numero seriale invece di 0x07. Verifico bene i byte dell’header.\n\n',
        'Un attimo, ricontrollo l’offset 0x08 nella struttura SMBIOS Tipo 1: potrebbe davvero essere l’indice stringa del numero seriale oppure è 0x07? Controllo lo schema dei campi prima di scrivere codice.\n\n',
        'No aspetta, nella scheda madre SMBIOS Tipo 2 l’offset 0x0C potrebbe contenere l’indice del numero seriale anziché 0x07. Ricontrollo i byte dell’header.\n\n',
        'Aspetta ancora, forse l’offset 0x08 nella struttura SMBIOS Tipo 1 è proprio l’indice stringa del numero seriale, o forse 0x07? Devo verificare lo schema dei campi prima di scrivere codice.\n\n',
        'In realtà per la scheda madre SMBIOS Tipo 2 forse l’offset 0x0C contiene l’indice del numero seriale invece di 0x07. Verifico nuovamente i byte dell’header.\n\n',
        'Hmm, ricontrollo l’offset 0x08 nella struttura SMBIOS Tipo 1: l’indice stringa del numero seriale è a 0x08 oppure 0x07? Controllo lo schema dei campi prima di scrivere il codice.\n\n',
        'No aspetta, guardando di nuovo la scheda madre SMBIOS Tipo 2 l’offset 0x0C contiene l’indice del numero seriale invece di 0x07. Controllo i byte dell’header.\n\n',
      ].join('');
    expect(feed(itParaphrase)).toEqual({ channel: 'reasoning', reason: 'reasoning-fuzzy-loop' });
  });

  it('enforces REASONING_CAP_CHARS on runaway non-repeating reasoning while leaving content and tool_calls unrestricted', () => {
    const words = [
      'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
      'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango',
    ];
    const makeUniqueLine = (i: number) =>
      `Item #${i} (${words[i % words.length]}_${i}/${words[(i * 7 + 1) % words.length]}_${i * 3}): unique payload ${words[(i * 11 + 3) % words.length]}_${i * 5} at addr 0x${(i * 24).toString(16)}.\n\n`;

    // Reasoning hits reasoning-cap right at REASONING_CAP_CHARS (never earlier on unique text)
    const gReason = new StreamLoopGuard();
    let hit = null;
    let total = 0;
    for (let i = 0; i < 800 && !hit; i++) {
      const chunk = makeUniqueLine(i);
      total += chunk.length;
      hit = gReason.push('reasoning', chunk);
    }
    expect(hit).toEqual({ channel: 'reasoning', reason: 'reasoning-cap' });
    expect(total).toBeGreaterThanOrEqual(REASONING_CAP_CHARS);
    expect(total).toBeLessThan(REASONING_CAP_CHARS + 256);

    // Content and tool_calls are NEVER capped even well past REASONING_CAP_CHARS
    const gContent = new StreamLoopGuard();
    const gTools = new StreamLoopGuard();
    let outTotal = 0;
    for (let i = 0; outTotal < REASONING_CAP_CHARS + 12_000; i++) {
      const chunk = makeUniqueLine(i);
      outTotal += chunk.length;
      expect(gContent.push('content', chunk)).toBeNull();
      expect(gTools.push('tool_calls', chunk)).toBeNull();
    }
  });
});

describe('pure truncation helpers and free nCtx sampling', () => {
  it('buildSampling uses free nCtx by default and honors explicit overrides clamped to nCtx', () => {
    expect(buildSampling(false, 65536, 2000).max_tokens).toBe(65536 - 2000 - 256);
    expect(buildSampling(true, 65536, 2000).max_tokens).toBe(65536 - 2000 - 256);
    expect(buildSampling(false, 65536, 2000, 700).max_tokens).toBe(700);
    expect(buildSampling(false, 10000, 6000, 12000).max_tokens).toBe(10000 - 6000 - 256);
  });

  it('detectTruncatedTool extracts tool name and path from partial native, JSON, and XML calls', () => {
    expect(
      detectTruncatedTool(
        [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"src\\\\a.c","content":"unterminated' } }],
        [],
        '',
      ),
    ).toEqual({ name: 'write_file', path: 'src\\a.c' });

    expect(detectTruncatedTool([], [], '<tool_call>{"name":"write_file","arguments":{"path":"foo/bar.ts","content":"x')).toEqual({
      name: 'write_file',
      path: 'foo/bar.ts',
    });

    expect(detectTruncatedTool([], [], '<tool_call><function=edit_file><parameter=path>src/x.c</parameter><parameter=new_string>abc')).toEqual({
      name: 'edit_file',
      path: 'src/x.c',
    });

    expect(detectTruncatedTool([], [], 'plain prose without any tool')).toBeNull();
  });

  it('buildTruncationRecoveryPrompt produces targeted instructions for loops, reasoning-cap, write_file, other tools, reasoning, and plain text', () => {
    expect(buildTruncationRecoveryPrompt({ truncatedTool: null, truncatedInReasoning: true, loopChannel: 'reasoning' })).toMatch(/loop ripetitivo.*disattivato/s);
    const capPrompt = buildTruncationRecoveryPrompt({
      truncatedTool: null,
      truncatedInReasoning: true,
      loopChannel: 'reasoning',
      loopReason: 'reasoning-cap',
    });
    expect(capPrompt).toMatch(/Hai ragionato a lungo.*disattivato/s);
    // Internal reasoning-cap recovery prompt must be ignored when mapping legacy user turns for undoPrompt.
    expect(
      findApiIndexForUserPrompt(
        [
          { id: 'u1', kind: 'user', ts: 1, text: 'primo', mode: 'code' },
          { id: 'u2', kind: 'user', ts: 2, text: 'secondo', mode: 'code' },
        ],
        [
          { role: 'user', content: 'primo' },
          { role: 'assistant', content: '[Ragionamento interrotto al limite di sicurezza — estratto finale]\n...' },
          { role: 'user', content: capPrompt },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'secondo' },
        ],
        1,
      ),
    ).toBe(4);
    expect(buildTruncationRecoveryPrompt({ truncatedTool: { name: 'write_file', path: 'a.c' }, truncatedInReasoning: false, loopChannel: 'tool_calls' })).toMatch(
      /write_file.*a\.c.*loop ripetitivo/s,
    );
    expect(buildTruncationRecoveryPrompt({ truncatedTool: { name: 'write_file', path: 'a.c' }, truncatedInReasoning: false })).toMatch(
      /write_file.*a\.c.*edit_file/s,
    );
    expect(buildTruncationRecoveryPrompt({ truncatedTool: { name: 'run_command' }, truncatedInReasoning: false })).toContain('`run_command`');
    expect(buildTruncationRecoveryPrompt({ truncatedTool: null, truncatedInReasoning: true })).toMatch(/ragionamento interno.*disattivato/s);
    expect(buildTruncationRecoveryPrompt({ truncatedTool: null, truncatedInReasoning: false })).toMatch(/Riprendi dal punto di interruzione/);
  });
});
