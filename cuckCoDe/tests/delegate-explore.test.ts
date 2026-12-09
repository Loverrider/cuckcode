// Upgrade 3 end-to-end: delegate_explore through the real AgentRunner (mock llama on port 0).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EXPLORER_TOOLS } from '../src/main/agent/explorer';
import { buildSystemPrompt } from '../src/main/agent/prompts';
import { executeTool, getToolSchemas, isMutatingCall } from '../src/main/agent/tools';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { createHarness, startMockLlama, waitFor, type Harness, type MockLlama } from './helpers/harness';

type Req = MockLlama['requests'][number];
const isExplorerReq = (r: Req) => String(r.messages[0]?.content ?? '').includes('ESPLORATORE');
const toolNamesOf = (r: Req) => (r.tools ?? []).map((t) => t.function.name);

let mock: MockLlama;
const harnesses: Harness[] = [];

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
});
afterAll(async () => {
  await mock.close();
});
afterEach(() => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  mock.requests.length = 0;
});

function setup(): Harness {
  const h = createHarness(mock);
  harnesses.push(h);
  fs.mkdirSync(path.join(h.root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(h.root, 'src', 'target.txt'), 'alpha SEGRETO-FILE-77\nbeta\n');
  return h;
}

describe('delegate_explore (runner integration)', () => {
  it('runs the isolated explorer serially and returns only the compact report to the main turn', async () => {
    const h = setup();
    await h.runner.submit('[[delegate-explore]] indaga il problema');

    const kinds = mock.requests.map((r) => (isExplorerReq(r) ? 'explorer' : 'main'));
    expect(kinds).toEqual(['main', 'explorer', 'explorer', 'explorer', 'main']);

    // Isolation: the explorer never sees the main conversation...
    for (const r of mock.requests.filter(isExplorerReq)) {
      expect(JSON.stringify(r.messages)).not.toContain('indaga il problema');
      expect(toolNamesOf(r).every((n) => EXPLORER_TOOLS.includes(n))).toBe(true);
    }
    // ...and the main turn never sees the explorer's raw file dumps, only its report.
    const mainFollowUp = JSON.stringify(mock.requests[4].messages);
    expect(JSON.stringify(mock.requests[3].messages)).toContain('SEGRETO-FILE-77');
    expect(mainFollowUp).not.toContain('SEGRETO-FILE-77');
    expect(mainFollowUp).toContain('REPORT ESPLORATORE');
    expect(mainFollowUp).toContain('CAUSA-MOCK-42');
    expect(toolNamesOf(mock.requests[0])).toContain('delegate_explore');

    const card = h.tools().find((t) => t.tool === 'delegate_explore');
    expect(card?.status).toBe('done');
    expect(card?.mutating).toBe(false);
    expect(card?.title).toContain('delegate_explore');
    expect(card?.output).toContain('CAUSA-MOCK-42');
    expect(h.assistants().at(-1)?.text).toContain('Esplorazione delegata completata');
    // The explorer report is a diagnosis: the next main step thinks deep (pre-edit) with free nCtx budget.
    expect(mock.requests[4].chat_template_kwargs?.enable_thinking).toBe(true);
    expect(mock.requests[4].max_tokens).toBeGreaterThan(8192);
    expect(h.runner.getState()).toMatchObject({ running: false, phase: 'idle' });
  });

  it('streams the explorer progress into the existing tool card', async () => {
    const h = setup();
    const outputs: string[] = [];
    const run = h.runner.submit('[[delegate-explore]] indaga');
    await waitFor(() => {
      const c = h.tools().find((t) => t.tool === 'delegate_explore');
      if (c?.output) outputs.push(c.output);
      return c?.status === 'done';
    });
    await run;
    expect(outputs.some((o) => o.includes('Esploratore · passo'))).toBe(true);
  });

  it('/stop interrupts the explorer immediately and ends the turn cleanly', async () => {
    const h = setup();
    const run = h.runner.submit('[[delegate-explore-slow]] indaga');
    await waitFor(() => mock.requests.some(isExplorerReq));
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    h.runner.stop();
    await run;
    await h.runner.idle();
    expect(Date.now() - t0).toBeLessThan(2000);
    const card = h.tools().find((t) => t.tool === 'delegate_explore');
    expect(card?.status).toBe('error');
    expect(card?.output).toContain('interrotta');
    const count = mock.requests.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(mock.requests.length).toBe(count); // nothing runs after the stop
    expect(mock.requests.at(-1) && isExplorerReq(mock.requests.at(-1)!)).toBe(true);
    expect(h.runner.getState()).toMatchObject({ running: false, phase: 'idle' });
  });

  it('is available (read-only) in plan mode too', async () => {
    const h = setup();
    await h.runner.submit('/plan [[delegate-explore]] indaga');
    expect(h.tools().find((t) => t.tool === 'delegate_explore')?.status).toBe('done');
    expect(h.exists('pwned.txt')).toBe(false);
  });

  it('is exposed in every mode, non-mutating, and unavailable without a runner backend', async () => {
    expect(getToolSchemas(false).map((t) => t.function.name)).toContain('delegate_explore');
    expect(getToolSchemas(true).map((t) => t.function.name)).toContain('delegate_explore');
    expect(isMutatingCall('delegate_explore', { question: 'x' })).toBe(false);
    const res = await executeTool(
      'delegate_explore',
      { question: 'dove?' },
      { root: process.cwd(), mode: 'code', settings: DEFAULT_SETTINGS, signal: new AbortController().signal, git: {} as never, setTodos: () => undefined },
    );
    expect(res.status).toBe('error');
    expect(res.output).toContain('non disponibile');
  });

  it('the system prompt carries the 3-line discipline and points to delegate_explore', () => {
    const p = buildSystemPrompt({ mode: 'goal', workspace: 'C:\\ws' });
    expect(p).toContain('Diagnosi:');
    expect(p).toContain('File da modificare:');
    expect(p).toContain('Verifica:');
    expect(p).toContain('delegate_explore');
  });
});
