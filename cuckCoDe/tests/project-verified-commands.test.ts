// "Come si verifica" in the project hub: test/build commands that passed in verified goals/fixes, so an agent that
// knows nothing about a project finds how to check it in the vault (the project's own commands, not guessed ones).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryService } from '../src/main/services/memory-service';
import { MemoryVaultSync } from '../src/main/services/memory-vault-sync';
import { isVerificationCommand } from '../src/main/vault/error-memory';
import { VaultIndex } from '../src/main/vault/indexer';
import { makeTempDir, removeDir } from './helpers/harness';
import { createFixtureVault, manualSnapshot, type FixtureVault } from './helpers/vault-fixture';

const dirs: string[] = [];
const fixtures: FixtureVault[] = [];
const tmp = (p: string): string => {
  const d = makeTempDir(p);
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
  while (fixtures.length) fixtures.pop()!.cleanup();
});

describe('isVerificationCommand', () => {
  it('accepts test/build/typecheck/lint runners, with the cd prefix and output filters Qwen4 adds', () => {
    for (const c of [
      'npm test',
      'npm run verify',
      'cd C:\\ws\\app; npm test 2>&1 | Select-Object -Last 40',
      'npx vitest run tests/a.test.ts',
      'npx tsc --noEmit',
      'node --test test/',
      'pnpm run build',
      'python -m pytest -q',
      'cargo test',
      'go vet ./...',
      'dotnet test',
      'powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1',
      'rojo build -o game.rbxlx',
      'lune run test',
    ]) expect(isVerificationCommand(c), c).toBe(true);
  });

  it('rejects installs, git, file operations, servers and echoes', () => {
    for (const c of [
      'npm install',
      'npm i -D vitest',
      'git commit -m "fix tests"',
      'mkdir src',
      'Remove-Item -Recurse dist',
      'node server.js',
      'echo test',
      'npm run dev',
      '',
    ]) expect(isVerificationCommand(c), c).toBe(false);
  });
});

async function setup() {
  const fx = createFixtureVault();
  fixtures.push(fx);
  const memFile = path.join(tmp('cuck-vc-mem'), 'memory.json');
  const proj = tmp('cuck-vc-proj');
  const mem = new MemoryService({ filePath: memFile, getKnownProjects: () => [proj] });
  await mem.syncFromDisk();
  let index = await VaultIndex.build(fx.root);
  const sync = new MemoryVaultSync(mem, () => ({ root: fx.root, writable: true, index }), { debounceMs: 10 });
  const hubRel = `_cuckCoDe/Projects/${mem.projectHubName(proj)}.md`;
  const run = async () => {
    index = await VaultIndex.build(fx.root);
    await sync.flush();
  };
  return { fx, mem, proj, memFile, hubRel, run };
}

describe('recordVerifiedCommands', () => {
  it('keeps only verification commands, without cd/filters, one per form, newest first, max 6, persisted', async () => {
    const { mem, proj, memFile } = await setup();
    const t0 = Date.UTC(2026, 11, 12, 10);
    expect(await mem.recordVerifiedCommands(proj, ['npm install', 'cd C:\\x; npm test 2>&1 | Select-Object -Last 40', 'git add .'], t0)).toBe(true);
    expect(mem.getSnapshot().projects[0].verifiedCommands).toEqual([{ command: 'npm test', at: t0 }]);
    // same form again: no change; a new command goes first, the older keeps its place
    expect(await mem.recordVerifiedCommands(proj, ['NPM TEST'], t0 + 1)).toBe(true); // date refreshed
    expect(await mem.recordVerifiedCommands(proj, ['npm run build', 'npx tsc --noEmit'], t0 + 2)).toBe(true);
    expect(mem.getSnapshot().projects[0].verifiedCommands!.map((c) => c.command)).toEqual(['npx tsc --noEmit', 'npm run build', 'NPM TEST']);
    expect(await mem.recordVerifiedCommands(proj, ['mkdir x', 'npm install'])).toBe(false);
    expect(await mem.recordVerifiedCommands(null, ['npm test'])).toBe(false);
    for (const c of ['cargo test', 'go test ./...', 'dotnet test', 'pytest -q']) await mem.recordVerifiedCommands(proj, [c], t0 + 3);
    expect(mem.getSnapshot().projects[0].verifiedCommands).toHaveLength(6);
    // reloaded from disk unchanged; a corrupt entry in the file is dropped, not trusted
    const again = new MemoryService({ filePath: memFile, getKnownProjects: () => [proj] });
    expect(again.getSnapshot().projects[0].verifiedCommands).toEqual(mem.getSnapshot().projects[0].verifiedCommands);
    const raw = JSON.parse(fs.readFileSync(memFile, 'utf8'));
    raw.projects[0].verifiedCommands = [{ command: 'npm test', at: 1 }, { command: 42, at: 2 }, { command: 'x'.repeat(500), at: 3 }, null];
    fs.writeFileSync(memFile, JSON.stringify(raw));
    expect(new MemoryService({ filePath: memFile, getKnownProjects: () => [proj] }).getSnapshot().projects[0].verifiedCommands).toEqual([{ command: 'npm test', at: 1 }]);
  });

  it('the stable memory block tells the model how this project was verified (only for the active project)', async () => {
    const { mem, proj } = await setup();
    expect(mem.buildPromptBlock(proj)).toBe('');
    await mem.recordVerifiedCommands(proj, ['npm run verify']);
    expect(mem.buildPromptBlock(proj)).toContain('Comandi di verifica già riusciti in questo progetto: `npm run verify`');
    expect(mem.buildPromptBlock(tmp('cuck-vc-other'))).not.toContain('npm run verify');
  });

  it('the hub shows them in their own section, which the Obsidian read-back never turns into facts; user notes untouched', async () => {
    const { fx, mem, proj, hubRel, run } = await setup();
    const before = manualSnapshot(fx.root);
    await mem.addFact({ category: 'convention', text: 'Test con node:test', scope: 'project', projectRoot: proj, source: 'user' });
    await mem.recordVerifiedCommands(proj, ['cd C:\\ws; npm run verify', 'echo `a`; npm test'], Date.UTC(2026, 11, 12));
    await run();
    const hub = fx.read(hubRel);
    expect(hub).toContain('## Come si verifica');
    expect(hub).toContain('- `npm run verify` — ok 2026-12-12');
    expect(hub).toContain('- `` echo `a`; npm test `` — ok 2026-12-12'); // a backtick in the command keeps valid inline code
    expect(hub.indexOf('## Memoria del progetto')).toBeLessThan(hub.indexOf('## Come si verifica'));
    const factsBefore = mem.getSnapshot().facts.map((f) => f.text).sort();
    fx.write(hubRel, `${hub}\n`); // any change on disk triggers the read-back of the hub
    await run();
    expect(mem.getSnapshot().facts.map((f) => f.text).sort()).toEqual(factsBefore);
    expect(manualSnapshot(fx.root)).toEqual(before);
  });
});
