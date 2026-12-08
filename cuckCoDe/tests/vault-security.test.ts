// Vault Brain security + portability: vault-context.cjs is strictly opt-in (no RCE from untrusted repos), no personal default
// vault, generic folder -> area mapping with an optional <vault>/.cuckcode-vault.json.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { areaOfPath, detectTurnAreas, loadAreaOverrides } from '../src/main/vault/areas';
import { VaultIndex } from '../src/main/vault/indexer';
import { vaultApprovalKey } from '../src/main/vault/vault-paths';
import { makeTempDir, removeDir } from './helpers/harness';
import { createFixtureVault, makeVaultService, SCRIPT_REL, type FixtureVault } from './helpers/vault-fixture';

/** A vault-context.cjs that proves it ran by writing a marker file; it also prints a valid brief. */
const markerScript = (marker: string) => `
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
console.log(JSON.stringify({ area: process.argv[3], entrypoint: null, mandatoryNotes: [], hardRules: ['regola-script-' + process.argv[3]] }));
`;

const PROMPT = { prompt: 'sistema il layout della landing', modifyingCode: true };

describe('vault-context.cjs execution gate (opt-in, global approved vault only)', () => {
  let fx: FixtureVault;
  let tmp: string;
  let marker: string;

  beforeEach(() => {
    fx = createFixtureVault();
    tmp = makeTempDir('cuck-vsec');
    marker = path.join(tmp, 'marker.txt');
    fx.write(SCRIPT_REL, markerScript(marker));
  });
  afterEach(() => {
    fx.cleanup();
    removeDir(tmp);
  });

  it('does not run when the global vault has the toggle off', async () => {
    const { vault } = await makeVaultService(fx.root, { vaultUseContextScript: false });
    await vault.prepareTurn(PROMPT);
    expect(fs.existsSync(marker)).toBe(false);
    vault.dispose();
  });

  it('does not run when the toggle is on but the vault is not approved', async () => {
    const { vault } = await makeVaultService(fx.root, { vaultUseContextScript: true, vaultContextScriptApproved: [] });
    await vault.prepareTurn(PROMPT);
    expect(fs.existsSync(marker)).toBe(false);
    vault.dispose();
  });

  it('does not run for a vault declared by the project (CLAUDE.md), even when toggled on and approved', async () => {
    const project = path.join(tmp, 'untrusted-repo');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), `# Repo\n\nVault dedicato: ${fx.root}\n`, 'utf8');
    const key = vaultApprovalKey(fx.root)!;
    const { vault } = await makeVaultService(
      fx.root,
      { vaultPath: '', vaultUseContextScript: true, vaultContextScriptApproved: [key] },
      { root: project, mainWorktree: null },
    );
    expect(vault.getInfo()).toMatchObject({ source: 'dedicated', hasContextScript: true });
    await vault.prepareTurn(PROMPT);
    expect(fs.existsSync(marker)).toBe(false);
    vault.dispose();
  });

  it('does not run for a per-project vault (vaultByProject), even when toggled on and approved', async () => {
    const project = path.join(tmp, 'repo');
    fs.mkdirSync(project, { recursive: true });
    const key = vaultApprovalKey(fx.root)!;
    const { vault } = await makeVaultService(
      fx.root,
      { vaultPath: '', vaultByProject: { [project]: fx.root }, vaultUseContextScript: true, vaultContextScriptApproved: [key] },
      { root: project, mainWorktree: null },
    );
    expect(vault.getInfo().source).toBe('dedicated');
    await vault.prepareTurn(PROMPT);
    expect(fs.existsSync(marker)).toBe(false);
    vault.dispose();
  });

  it('runs for the approved global vault with the toggle on', async () => {
    const key = vaultApprovalKey(fx.root)!;
    const { vault } = await makeVaultService(fx.root, { vaultUseContextScript: true, vaultContextScriptApproved: [key] });
    const turn = await vault.prepareTurn(PROMPT);
    expect(fs.existsSync(marker)).toBe(true);
    expect(turn?.text).toContain('regola-script-web');
    vault.dispose();
  });
});

describe('settings: no personal default vault, script opt-in, approval list', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir('cuck-vset');
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    removeDir(dir);
  });

  it('defaults: vaultPath empty without CUCK_DEFAULT_VAULT, script off, nothing approved', async () => {
    vi.stubEnv('CUCK_DEFAULT_VAULT', '');
    const { DEFAULT_SETTINGS } = await import('../src/main/services/settings-store');
    expect(DEFAULT_SETTINGS.vaultPath).toBe('');
    expect(DEFAULT_SETTINGS.vaultUseContextScript).toBe(false);
    expect(DEFAULT_SETTINGS.vaultContextScriptApproved).toEqual([]);
  });

  it('CUCK_DEFAULT_VAULT is used only when it is an existing folder', async () => {
    vi.stubEnv('CUCK_DEFAULT_VAULT', dir);
    expect((await import('../src/main/services/settings-store')).DEFAULT_SETTINGS.vaultPath).toBe(dir);
    vi.resetModules();
    vi.stubEnv('CUCK_DEFAULT_VAULT', path.join(dir, 'missing'));
    expect((await import('../src/main/services/settings-store')).DEFAULT_SETTINGS.vaultPath).toBe('');
  });

  it('enabling the script approves the current vaultPath only; a vaultPath change does not carry the approval; patches cannot write the list', async () => {
    const { SettingsStore } = await import('../src/main/services/settings-store');
    const a = path.join(dir, 'vault-a');
    const b = path.join(dir, 'vault-b');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const store = new SettingsStore(path.join(dir, 'settings.json'));
    store.update({ vaultPath: a });
    expect(store.get().vaultContextScriptApproved).toEqual([]);
    const s1 = store.update({ vaultUseContextScript: true });
    expect(s1.vaultContextScriptApproved).toEqual([vaultApprovalKey(a)]);
    const s2 = store.update({ vaultPath: b });
    expect(s2.vaultUseContextScript).toBe(true);
    expect(s2.vaultContextScriptApproved).toEqual([vaultApprovalKey(a)]); // b is NOT approved
    store.update({ vaultContextScriptApproved: [vaultApprovalKey(b)] } as never); // main-managed field: silently ignored
    expect(store.get().vaultContextScriptApproved).toEqual([vaultApprovalKey(a)]);
  });

  it('sanitizes the approved list on load (strings only, max 50) and defaults a missing flag to off', async () => {
    const { SettingsStore } = await import('../src/main/services/settings-store');
    const file = path.join(dir, 'settings.json');
    const many = Array.from({ length: 80 }, (_, i) => `/v/${i}`);
    fs.writeFileSync(file, JSON.stringify({ vaultContextScriptApproved: [5, null, '', {}, ...many] }), 'utf8');
    const s = new SettingsStore(file).get();
    expect(s.vaultContextScriptApproved).toHaveLength(50);
    expect(s.vaultContextScriptApproved.every((x) => typeof x === 'string' && x !== '')).toBe(true);
    expect(s.vaultUseContextScript).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ vaultContextScriptApproved: 'nope' }), 'utf8');
    expect(new SettingsStore(file).get().vaultContextScriptApproved).toEqual([]);
  });
});

describe('areas: generic folder mapping + .cuckcode-vault.json', () => {
  let root: string;
  beforeEach(() => {
    root = makeTempDir('cuck-varea');
  });
  afterEach(() => removeDir(root));

  it('maps English folder names (case/punctuation-insensitive) and keeps the Italian ones', () => {
    const cases: Array<[string, string]> = [
      ['web/x.md', 'web'], ['Frontend/x.md', 'web'], ['Front end design/x.md', 'web'], ['Web Design/x.md', 'web'],
      ['Code/x.md', 'codice'], ['Programming/x.md', 'codice'], ['Engineering/x.md', 'codice'],
      ['Agents/x.md', 'agenti'], ['AI/x.md', 'ai'], ['ML/x.md', 'ai'],
      ['Security/x.md', 'sicurezza'], ['Cybersecurity/x.md', 'sicurezza'],
      ['Games/x.md', 'giochi'], ['GameDev/x.md', 'giochi'],
      ['Web Excellence/x.md', 'web'], ['Programmazione/x.md', 'codice'], ['Sviluppo Giochi/x.md', 'giochi'], ['Unknown/x.md', 'altro'],
    ];
    for (const [rel, area] of cases) expect(areaOfPath(rel), rel).toBe(area);
  });

  it('legacy loosely-named front-end folders map to web by prefix', () => {
    const legacy = `Front end des${'ing'}`; // a historical misspelling, built at runtime
    expect(areaOfPath(`${legacy}/Le 9 House Rules.md`)).toBe('web');
    expect(areaOfPath('Front-end Notes/x.md')).toBe('web');
    expect(areaOfPath('Webdesign Archive/x.md')).toBe('web');
  });

  it('a removed personal keyword no longer routes a prompt to codice', () => {
    expect(detectTurnAreas({ prompt: 'spoo' + 'fer' })).not.toContain('codice');
  });

  it('.cuckcode-vault.json overrides the built-in mapping when the vault is indexed', async () => {
    fs.mkdirSync(path.join(root, 'Notes'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Code'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Notes', 'a.md'), '# A\ntesto\n', 'utf8');
    fs.writeFileSync(path.join(root, 'Code', 'b.md'), '# B\ntesto\n', 'utf8');
    fs.writeFileSync(path.join(root, '.cuckcode-vault.json'), JSON.stringify({ areas: { Notes: 'sicurezza', Code: 'games-not-an-area', '': 'web', Bad: 5 } }), 'utf8');
    const idx = await VaultIndex.build(root);
    expect(idx.notes.get('Notes/a.md')?.area).toBe('sicurezza');
    expect(idx.notes.get('Code/b.md')?.area).toBe('codice'); // unknown area value ignored -> built-in mapping stays
    const o = await loadAreaOverrides(root);
    expect([...o.entries()]).toEqual([['notes', 'sicurezza']]);
    fs.writeFileSync(path.join(root, '.cuckcode-vault.json'), JSON.stringify({ areas: { Code: 'web' } }), 'utf8');
    expect((await VaultIndex.build(root)).notes.get('Code/b.md')?.area).toBe('web'); // override beats the built-in
  });

  it('ignores invalid JSON, wrong shapes and oversized config files', async () => {
    const cfg = path.join(root, '.cuckcode-vault.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      fs.writeFileSync(cfg, '{ not json', 'utf8');
      expect((await loadAreaOverrides(root)).size).toBe(0);
      fs.writeFileSync(cfg, JSON.stringify({ areas: ['web'] }), 'utf8');
      expect((await loadAreaOverrides(root)).size).toBe(0);
      fs.writeFileSync(cfg, JSON.stringify({ areas: { Notes: 'web' }, pad: 'x'.repeat(70 * 1024) }), 'utf8');
      expect((await loadAreaOverrides(root)).size).toBe(0);
      fs.rmSync(cfg);
      expect((await loadAreaOverrides(root)).size).toBe(0); // missing file: silent
    } finally {
      warn.mockRestore();
    }
  });
});
