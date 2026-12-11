import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '../src/shared/types';

// Only `spawn` is replaced: no process is ever started.
const cp = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: cp.spawn };
});

import { ServerManager, startServerPort } from '../src/main/services/server-manager';

const ROOT = 'C:\\Qwen';

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid: number; exitCode: number | null };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  return child;
}

async function startWith(serverUrl: string, startScript: string): Promise<string[]> {
  const mgr = new ServerManager({
    getSettings: () => ({ serverUrl, startScript }) as Settings,
    getQwenRoot: () => ROOT,
    onStatus: () => {},
    onLog: () => {},
  });
  await mgr.start();
  mgr.dispose();
  expect(cp.spawn).toHaveBeenCalledTimes(1);
  return cp.spawn.mock.calls[0][1] as string[];
}

beforeEach(() => {
  cp.spawn.mockReset();
  cp.spawn.mockImplementation(() => fakeChild());
  // health probe: nothing is listening
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('startServerPort', () => {
  it('extracts the explicit port for start-server.ps1 only', () => {
    expect(startServerPort('start-server.ps1', 'http://127.0.0.1:8123')).toBe(8123);
    expect(startServerPort('Start-Server.PS1', 'http://localhost:9090/')).toBe(9090);
    expect(startServerPort('start-server.ps1', 'http://[::1]:7000')).toBe(7000);
    expect(startServerPort('start-server.ps1', 'http://127.0.0.1:65535')).toBe(65535);
  });

  it('returns null for a missing port, an invalid/out-of-range URL or another script', () => {
    expect(startServerPort('start-server.ps1', 'http://127.0.0.1')).toBeNull();
    expect(startServerPort('start-server.ps1', 'not a url')).toBeNull();
    expect(startServerPort('start-server.ps1', '')).toBeNull();
    expect(startServerPort('start-server.ps1', 'http://127.0.0.1:0')).toBeNull();
    expect(startServerPort('start-server.ps1', 'http://127.0.0.1:99999')).toBeNull();
    expect(startServerPort('custom.ps1', 'http://127.0.0.1:8123')).toBeNull();
  });
});

describe('ServerManager.start spawn arguments', () => {
  it('appends -Port taken from serverUrl for start-server.ps1', async () => {
    const args = await startWith('http://127.0.0.1:8123', 'start-server.ps1');
    expect(args).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expect.stringMatching(/start-server\.ps1$/), '-Port', '8123', '-Quant', 'IQ2_S']);
  });

  it('does not pass -Port when serverUrl has no explicit port', async () => {
    const args = await startWith('http://127.0.0.1', 'start-server.ps1');
    expect(args).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expect.stringMatching(/start-server\.ps1$/), '-Quant', 'IQ2_S']);
  });

  it('leaves the arguments untouched for any other script', async () => {
    const args = await startWith('http://127.0.0.1:8123', 'custom.ps1');
    expect(args).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expect.stringMatching(/custom\.ps1$/)]);
    expect(args).not.toContain('-Port');
  });
});
