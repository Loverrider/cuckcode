import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalData, TerminalExit } from '../src/shared/types';

// The spawn layer is mocked: no process is ever started.
const shell = vi.hoisted(() => ({
  runPowerShell: vi.fn(),
  killTree: vi.fn(),
}));
vi.mock('../src/main/agent/shell', () => shell);

import { TerminalService } from '../src/main/services/terminal';

const ROOT = 'C:\\Users\\u\\project';

function makeService(root: string | null = ROOT) {
  const data: TerminalData[] = [];
  const exits: TerminalExit[] = [];
  const onFinished = vi.fn();
  const svc = new TerminalService({
    getRoot: () => root,
    onData: (e) => data.push(e),
    onExit: (e) => exits.push(e),
    onFinished,
  });
  return { svc, data, exits, onFinished };
}

beforeEach(() => {
  shell.runPowerShell.mockReset();
  shell.killTree.mockReset();
  shell.runPowerShell.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
});

describe('TerminalService.run command filter', () => {
  it('a blocked command never spawns: system event with the reason, then exit code null', async () => {
    const { svc, data, exits } = makeService();
    const { id } = svc.run('Remove-Item -Recurse -Force C:\\');
    await vi.waitFor(() => expect(exits).toHaveLength(1));

    expect(shell.runPowerShell).not.toHaveBeenCalled();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ id, stream: 'system' });
    expect(data[0].data).toMatch(/bloccat/i);
    expect(data[0].data.trim().length).toBeGreaterThan('Comando bloccato:'.length);
    expect(exits[0]).toMatchObject({ id, code: null });
    expect(exits[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('format / shutdown style commands are blocked too', async () => {
    const { svc, exits } = makeService();
    svc.run('Format-Volume -DriveLetter D');
    svc.run('Stop-Computer -Force');
    await vi.waitFor(() => expect(exits).toHaveLength(2));
    expect(shell.runPowerShell).not.toHaveBeenCalled();
    expect(exits.every((e) => e.code === null)).toBe(true);
  });

  it('an allowed command spawns PowerShell in the workspace and reports the real exit', async () => {
    const { svc, data, exits, onFinished } = makeService();
    const { id } = svc.run('Get-ChildItem');
    await vi.waitFor(() => expect(exits).toHaveLength(1));

    expect(shell.runPowerShell).toHaveBeenCalledTimes(1);
    const [cmd, opts] = shell.runPowerShell.mock.calls[0];
    expect(cmd).toBe('Get-ChildItem');
    expect(opts.cwd).toBe(ROOT);
    expect(exits[0]).toMatchObject({ id, code: 0 });
    expect(data.filter((d) => d.stream === 'system')).toHaveLength(0);
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('streams stdout of an allowed command through onData', async () => {
    shell.runPowerShell.mockImplementation(async (_c: string, o: { onData: (s: 'stdout' | 'stderr', d: string) => void }) => {
      o.onData('stdout', 'hello\n');
      return { exitCode: 0, stdout: 'hello\n', stderr: '' };
    });
    const { svc, data, exits } = makeService();
    const { id } = svc.run('Write-Output hello');
    await vi.waitFor(() => expect(exits).toHaveLength(1));
    expect(data).toEqual([{ id, stream: 'stdout', data: 'hello\n' }]);
  });

  it('keeps rejecting an empty command and a missing workspace before any filtering', () => {
    expect(() => makeService().svc.run('   ')).toThrow(/vuoto/i);
    expect(() => makeService(null).svc.run('dir')).toThrow(/workspace/i);
    expect(shell.runPowerShell).not.toHaveBeenCalled();
  });
});
