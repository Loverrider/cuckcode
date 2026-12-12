// Qwen4 reasoning_effort wire format, quant resolution, start args and ensureOnline.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamChat } from '../src/main/agent/llm-client';
import { buildStartArgs, readInstalledModel, resolveQuant, ServerManager, startQuant } from '../src/main/services/server-manager';
import type { Settings } from '../src/shared/types';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const cp = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: cp.spawn };
});
// Never let a test run the real taskkill against a fake pid.
const kt = vi.hoisted(() => ({ killTree: vi.fn() }));
vi.mock('../src/main/agent/shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/agent/shell')>();
  return { ...actual, killTree: kt.killTree };
});

describe('llm-client reasoning_effort', () => {
  let m: ScriptedMock;
  afterEach(async () => {
    await m.close();
  });
  const kwargs = async (thinking: boolean, reasoningEffort?: 'high' | 'xhigh') => {
    m = await startScriptedMock(() => ({ text: 'ok' }));
    await streamChat({ baseUrl: m.url, messages: [{ role: 'user', content: 'x' }], thinking, nCtx: 65536, promptTokens: 100, reasoningEffort });
    return (m.requests[0] as { chat_template_kwargs?: Record<string, unknown> }).chat_template_kwargs;
  };
  it('sends reasoning_effort only when thinking is on', async () => {
    expect(await kwargs(true, 'xhigh')).toEqual({ enable_thinking: true, reasoning_effort: 'xhigh' });
  });
  it('never sends reasoning_effort when thinking is off', async () => {
    expect(await kwargs(false, 'high')).toEqual({ enable_thinking: false });
  });
  it('default (undefined) keeps the current behaviour', async () => {
    expect(await kwargs(true)).toEqual({ enable_thinking: true });
  });
});

describe('resolveQuant', () => {
  it('auto picks IQ3_XXS only when its gguf exists', () => {
    const seen: string[] = [];
    expect(resolveQuant('auto', 'C:\\Qwen', (p) => (seen.push(p), true))).toBe('IQ3_XXS');
    expect(seen[0]).toMatch(/GSQ-RCO-IQ3_XXS.*Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-abliterated-00001-of-00002\.gguf$/);
    expect(resolveQuant('auto', 'C:\\Qwen', () => false)).toBe('IQ2_S');
  });
  it('explicit values are returned as-is', () => {
    expect(resolveQuant('IQ2_S', 'C:\\Qwen', () => true)).toBe('IQ2_S');
    expect(resolveQuant('IQ3_XXS', 'C:\\Qwen', () => false)).toBe('IQ3_XXS');
  });
});

describe('installed model (setup manifest)', () => {
  const manifest = JSON.stringify({ schema: 1, id: 'qwen4-ud-iq4xs', name: 'UD IQ4_XS', alias: 'qwen4-35b-a3b-abliterated', model: 'models\\UD-IQ4_XS\\a.gguf' });
  it('reads schema-1 manifests, BOM included, and rejects anything else', () => {
    const seen: string[] = [];
    expect(readInstalledModel('C:\\Qwen', (p) => (seen.push(p), '\uFEFF' + manifest))).toEqual({
      id: 'qwen4-ud-iq4xs', name: 'UD IQ4_XS', alias: 'qwen4-35b-a3b-abliterated',
    });
    expect(seen[0]).toMatch(/models[\\/]installed-model\.json$/);
    expect(readInstalledModel('C:\\Qwen', () => '{not json')).toBeNull();
    expect(readInstalledModel('C:\\Qwen', () => JSON.stringify({ schema: 2, model: 'x.gguf' }))).toBeNull();
    expect(readInstalledModel('C:\\Qwen', () => JSON.stringify({ schema: 1 }))).toBeNull();
    expect(readInstalledModel('C:\\Qwen', () => { throw new Error('ENOENT'); })).toBeNull();
  });
  it('auto forwards no -Quant when the setup installed a model, even if a legacy gguf is still on disk', () => {
    const installed = { id: 'qwen4-ud-iq4xs', name: 'UD IQ4_XS', alias: null };
    expect(startQuant('auto', 'C:\\Qwen', () => true, installed)).toBeNull();
    expect(startQuant('auto', 'C:\\Qwen', () => true, null)).toBe('IQ3_XXS');
    expect(startQuant('auto', 'C:\\Qwen', () => false, null)).toBe('IQ2_S');
  });
  it('an explicit quant is always forwarded', () => {
    const installed = { id: 'x', name: 'x', alias: null };
    expect(startQuant('IQ2_S', 'C:\\Qwen', () => false, installed)).toBe('IQ2_S');
    expect(startQuant('IQ3_XXS', 'C:\\Qwen', () => false, null)).toBe('IQ3_XXS');
  });
});

describe('buildStartArgs', () => {
  const base = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'S.ps1'];
  it('appends -Port/-Quant/-CtxSize for start-server.ps1', () => {
    expect(buildStartArgs('S.ps1', { port: '8080', quant: 'IQ3_XXS', ctxSize: 32768, isStartServerScript: true })).toEqual([
      ...base, '-Port', '8080', '-Quant', 'IQ3_XXS', '-CtxSize', '32768',
    ]);
    expect(buildStartArgs('S.ps1', { isStartServerScript: true })).toEqual(base);
  });
  it('forwards nothing to other scripts', () => {
    expect(buildStartArgs('S.ps1', { port: '8080', quant: 'IQ2_S', ctxSize: 8192, isStartServerScript: false })).toEqual(base);
  });
});

describe('ServerManager.ensureOnline', () => {
  beforeEach(() => {
    cp.spawn.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const make = () =>
    new ServerManager({
      getSettings: () => ({ serverUrl: 'http://127.0.0.1:8080', startScript: 'start-server.ps1', modelQuant: 'IQ2_S', serverCtxSize: 32768 }) as Settings,
      getQwenRoot: () => 'C:\\Qwen',
      onStatus: () => {},
      onLog: () => {},
    });

  it('returns true without starting anything when already online', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: false }));
    const mgr = make();
    expect(await mgr.ensureOnline({ timeoutMs: 1000, allowRestart: true })).toBe(true);
    expect(cp.spawn).not.toHaveBeenCalled();
    mgr.dispose();
  });

  it('restarts its own process when it is alive but /health stays silent past the starting window (hung)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNRESET')));
    const children: Array<EventEmitter & { pid: number; exitCode: number | null; stdout: EventEmitter; stderr: EventEmitter }> = [];
    cp.spawn.mockImplementation(() => {
      const c = Object.assign(new EventEmitter(), { pid: 990000 + children.length, exitCode: null as number | null, stdout: new EventEmitter(), stderr: new EventEmitter() });
      children.push(c);
      return c;
    });
    kt.killTree.mockImplementation((c: (typeof children)[number]) => {
      c.exitCode = 1;
      c.emit('exit', 1);
    });
    const logs: string[] = [];
    const mgr = new ServerManager({
      getSettings: () => ({ serverUrl: 'http://127.0.0.1:8080', startScript: 'start-server.ps1', modelQuant: 'IQ2_S', serverCtxSize: 32768 }) as Settings,
      getQwenRoot: () => 'C:\\Qwen',
      onStatus: () => {},
      onLog: (lines: string[]) => {
        logs.splice(0, logs.length, ...lines);
      },
    });
    await mgr.start();
    expect(cp.spawn).toHaveBeenCalledTimes(1);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 11 * 60_000); // past the 10-min starting window
    try {
      expect(await mgr.ensureOnline({ timeoutMs: 300, allowRestart: true })).toBe(false);
    } finally {
      clock.mockRestore();
    }
    expect(kt.killTree).toHaveBeenCalledWith(children[0]);
    expect(cp.spawn).toHaveBeenCalledTimes(2);
    expect(logs.join('\n')).toMatch(/non risponde: riavvio automatico/);
    mgr.dispose();
  });

  it('returns false without starting when offline and allowRestart=false', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const mgr = make();
    expect(await mgr.ensureOnline({ timeoutMs: 1000, allowRestart: false })).toBe(false);
    expect(cp.spawn).not.toHaveBeenCalled();
    mgr.dispose();
  });
});
