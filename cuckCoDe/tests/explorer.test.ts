import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildExplorerSystemPrompt,
  EXPLORER_TOOLS,
  formatExplorerResult,
  runExplorer,
  type ExplorerOptions,
} from '../src/main/agent/explorer';
import { GitService } from '../src/main/services/git-service';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { GIT_TEST_CONFIG, makeTempDir, removeDir, startMockLlama, type MockLlama } from './helpers/harness';

let mock: MockLlama;
let root: string;
const git = new GitService({ getRoot: () => root, setRoot: () => undefined }, { configArgs: GIT_TEST_CONFIG });

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
  root = makeTempDir('cuck-explorer');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'target.txt'), 'alpha handler here\nline two\n');
});

afterAll(async () => {
  await mock.close();
  removeDir(root);
});

function opts(question: string, extra: Partial<ExplorerOptions> = {}): ExplorerOptions {
  return {
    question,
    baseUrl: mock.url,
    model: 'qwen4-mock',
    nCtx: 16384,
    root,
    settings: { ...DEFAULT_SETTINGS },
    git,
    think: 'auto',
    signal: new AbortController().signal,
    ...extra,
  };
}

/** Requests recorded since `from`. */
const since = (from: number) => mock.requests.slice(from);

describe('runExplorer', () => {
  it('happy path: search -> read -> report', async () => {
    const from = mock.requests.length;
    const r = await runExplorer(opts('Dove si gestisce alpha? [[explore]]'));
    expect(r.stopReason).toBe('answered');
    expect(r.report).toContain('CAUSA-MOCK-42');
    expect(r.filesRead).toEqual(['src/target.txt']);
    expect(r.toolCalls).toBe(2);
    expect(since(from)).toHaveLength(3);
    const out = formatExplorerResult(r);
    expect(out.startsWith('[REPORT ESPLORATORE — contesto isolato · 3 passi · 2 tool · 1 file letti]')).toBe(true);
    expect(formatExplorerResult({ ...r, stopReason: 'budget' })).toContain('· stop: budget]');
  });

  it('isolation: private context and read-only tool list', async () => {
    const from = mock.requests.length;
    await runExplorer(opts('Domanda isolata [[explore]]'));
    const reqs = since(from);
    const first = reqs[0];
    expect(first.messages).toHaveLength(2);
    expect(first.messages[0].role).toBe('system');
    expect(first.messages[0].content).toContain('ESPLORATORE');
    expect(first.messages[1]).toEqual({ role: 'user', content: 'Domanda isolata [[explore]]' });
    for (const rq of reqs) {
      const names = (rq.tools ?? []).map((t) => t.function.name);
      for (const n of names) expect(EXPLORER_TOOLS).toContain(n);
      for (const bad of ['write_file', 'edit_file', 'run_command', 'update_todo', 'delegate_explore', 'web_search', 'web_fetch', 'memory_search']) {
        expect(names).not.toContain(bad);
      }
      expect(names.some((n) => n.startsWith('vault_'))).toBe(false);
    }
    expect((first.tools ?? []).map((t) => t.function.name)).toEqual(expect.arrayContaining(['read_file', 'search_files', 'list_dir']));
  });

  it('refuses write tools and never executes them', async () => {
    const from = mock.requests.length;
    const r = await runExplorer(opts('Prova scrittura [[explore-write]]'));
    expect(fs.existsSync(path.join(root, 'pwned.txt'))).toBe(false);
    const toolMsg = since(from)[1].messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('non consentito');
    expect(r.toolCalls).toBe(0);
    expect(r.stopReason).toBe('answered');
  });

  it('forces a final report without tools at the step limit', async () => {
    const from = mock.requests.length;
    const r = await runExplorer(opts('Loop [[explore-loop]]', { maxSteps: 3 }));
    const reqs = since(from);
    expect(reqs).toHaveLength(3);
    expect(reqs[0].tools?.length).toBeGreaterThan(0);
    expect(reqs[2].tools ?? []).toHaveLength(0);
    expect(r.stopReason).toBe('max_steps');
    expect(r.report).toContain('REPORT-FORZATO');
  });

  it('aborts a slow stream quickly with AbortError', async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    const p = runExplorer(opts('Lento [[explore-slow]]', { signal: ac.signal, onProgress: () => setTimeout(() => ac.abort(), 150) }));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('truncates big tool outputs', async () => {
    const big = path.join(root, 'src', 'target.txt');
    const original = fs.readFileSync(big, 'utf8');
    fs.writeFileSync(big, `alpha\n${'x'.repeat(120 * 1024)}\n`);
    try {
      const from = mock.requests.length;
      await runExplorer(opts('Grosso [[explore]]'));
      const last = since(from)[2];
      const readMsg = last.messages.filter((m) => m.role === 'tool')[1];
      expect((readMsg.content ?? '').length).toBeLessThanOrEqual(6500);
    } finally {
      fs.writeFileSync(big, original);
    }
  });

  it('think off never enables thinking; think on only on the forced final', async () => {
    let from = mock.requests.length;
    await runExplorer(opts('Off [[explore-loop]]', { maxSteps: 2, think: 'off' }));
    for (const rq of since(from)) expect(rq.chat_template_kwargs?.enable_thinking).toBe(false);

    from = mock.requests.length;
    await runExplorer(opts('On [[explore-loop]]', { maxSteps: 3, think: 'on' }));
    const reqs = since(from);
    expect(reqs).toHaveLength(3);
    expect(reqs.map((rq) => rq.chat_template_kwargs?.enable_thinking)).toEqual([false, false, true]);
  });

  it('returns an error report when the server is unreachable', async () => {
    const dead = await startMockLlama({ port: 0 });
    const url = dead.url;
    await dead.close();
    const r = await runExplorer(opts('Irraggiungibile [[explore]]', { baseUrl: url }));
    expect(r.stopReason).toBe('error');
    expect(r.report.length).toBeGreaterThan(0);
    expect(r.filesRead).toEqual([]);
  });

  it('system prompt names the explorer and the step budget', () => {
    const s = buildExplorerSystemPrompt('C:\\ws', 5);
    expect(s).toContain('ESPLORATORE');
    expect(s).toContain('C:\\ws');
    expect(s).toContain('5 passi');
  });
});

describe('mock delegation scenario', () => {
  it('[[delegate-explore]] yields a native delegate_explore call', async () => {
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stream: true,
        messages: [
          { role: 'system', content: 'agente principale' },
          { role: 'user', content: 'Indaga [[delegate-explore]]' },
        ],
        tools: [{ type: 'function', function: { name: 'delegate_explore', parameters: {} } }],
      }),
    });
    const text = await res.text();
    expect(text).toContain('delegate_explore');
    const args = [...text.matchAll(/"arguments":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)).join('');
    expect(JSON.parse(args).question).toContain('[[explore]]');
  });
});
