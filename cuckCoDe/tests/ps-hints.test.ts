import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { formatPowerShellHints, powerShellHints } from '../src/main/agent/ps-hints';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { executeTool, type ToolContext } from '../src/main/agent/tools';
import { makeTempDir, removeDir } from './helpers/harness';

const NF = (name: string) => `${name} : Il termine '${name}' non è riconosciuto\n    + FullyQualifiedErrorId : CommandNotFoundException`;
const P = 'FullyQualifiedErrorId : NamedParameterNotFound';

describe('powerShellHints (pure)', () => {
  it('&& and || -> statement separator advice', () => {
    expect(powerShellHints('npm run build && npm test', 'InvalidEndOfLine')[0]).toContain('if ($?)');
    expect(powerShellHints('a || b', '')[0]).toContain('-not $?');
  });
  it('bash tools that are missing', () => {
    expect(powerShellHints('git log | head -n 5', NF('head'))[0]).toContain('Select-Object -First 5');
    expect(powerShellHints('tail -n 20 f.log', NF('tail'))[0]).toContain('Get-Content file -Tail 20');
    expect(powerShellHints('grep foo a.txt', NF('grep'))[0]).toContain('Select-String');
    expect(powerShellHints("sed -i 's/a/b/' f.txt", NF('sed'))[0]).toContain("(Get-Content f.txt) -replace 'a','b' | Set-Content f.txt");
    expect(powerShellHints('touch x.txt', NF('touch'))[0]).toContain('New-Item -ItemType File');
    expect(powerShellHints('which node', NF('which'))[0]).toContain('(Get-Command x).Source');
    expect(powerShellHints('cat a | wc -l', NF('wc'))[0]).toContain('Measure-Object -Line');
  });
  it('rm -rf / mkdir -p need a parameter error', () => {
    expect(powerShellHints('rm -rf dist', P)[0]).toContain('Remove-Item -Recurse -Force');
    expect(powerShellHints('mkdir -p a/b', P)[0]).toContain('New-Item -ItemType Directory -Force');
  });
  it('heredoc, export, /dev/null', () => {
    expect(powerShellHints("cat <<'EOF' > a.txt\nx\nEOF", 'FullyQualifiedErrorId : RedirectionNotSupported')[0]).toContain("@'");
    expect(powerShellHints('export FOO=1', '')[0]).toContain("$env:FOO = '1'");
    expect(powerShellHints('dir 2>/dev/null', '')[0]).toContain('2>$null');
  });
  it('unclosed quotes/braces from the error id', () => {
    expect(powerShellHints('Write-Output "abc', 'FullyQualifiedErrorId : TerminatorExpectedAtEndOfString')[0]).toContain('Virgolette');
    expect(powerShellHints('if ($a) {', 'FullyQualifiedErrorId : MissingEndCurlyBrace')[0]).toContain('Virgolette');
  });
  it('max 2 hints, formatted block', () => {
    const h = powerShellHints('export A=1 && touch x 2>/dev/null', NF('touch'));
    expect(h.length).toBe(2);
    const f = formatPowerShellHints(h);
    expect(f.startsWith('[SUGGERIMENTO POWERSHELL 5.1]\n- ')).toBe(true);
    expect(formatPowerShellHints([])).toBe('');
  });
  it('no hint for unrelated failures or quoted bash text', () => {
    expect(powerShellHints('npm test', 'FAIL tests/a.test.ts\n1 failed')).toEqual([]);
    expect(powerShellHints('Write-Output "a && b"', 'boom')).toEqual([]);
    expect(powerShellHints('grep foo a.txt', 'nessuna corrispondenza')).toEqual([]);
  });
});

describe('run_command integration (PowerShell 5.1)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) removeDir(dirs.pop()!);
  });
  const ctx = (): ToolContext => {
    const root = makeTempDir('cuck-pshints');
    dirs.push(root);
    return { root, mode: 'code', settings: { ...DEFAULT_SETTINGS }, signal: new AbortController().signal, git: {} as never, setTodos: () => undefined };
  };
  it('failing && command gets the hint, success does not', async () => {
    const c = ctx();
    const bad = await executeTool('run_command', { command: 'Write-Output a && Write-Output b' }, c);
    expect(bad.status).toBe('error');
    expect(bad.output).toContain('[SUGGERIMENTO POWERSHELL 5.1]');
    const ok = await executeTool('run_command', { command: 'Write-Output a' }, c);
    expect(ok.status).toBe('done');
    expect(ok.output).not.toContain('[SUGGERIMENTO POWERSHELL 5.1]');
    expect(fs.existsSync(c.root)).toBe(true);
  });
});
