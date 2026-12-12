// "Apri in Obsidian": only existing .md/.canvas notes inside the ACTIVE vault, opened through shell.openExternal(obsidian://open?path=...).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';
import { makeTempDir, removeDir } from './helpers/harness';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  openExternal: vi.fn(async (_url: string) => undefined),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => electron.handlers.set(channel, fn), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openExternal: electron.openExternal },
}));

import { registerIpc, type IpcDeps } from '../src/main/ipc';
import { obsidianOpenUrl, openInObsidian, resolveObsidianNote } from '../src/main/vault/obsidian-open';

let fx: FixtureVault;
let outside: string;
beforeEach(() => {
  fx = createFixtureVault({ '_cuckCoDe/Plans/2026-12-12-x.md': '# piano\n', 'Cartella.md/nota.md': '# dentro una cartella .md\n' });
  outside = makeTempDir('cuck-outside');
  fs.writeFileSync(path.join(outside, 'fuori.md'), '# fuori dal vault\n');
  electron.handlers.clear();
  electron.openExternal.mockClear();
});
afterEach(() => {
  fx.cleanup();
  removeDir(outside);
});

describe('resolveObsidianNote', () => {
  it('accepts vault-relative and absolute paths of existing .md / .canvas notes', () => {
    const md = path.join(fx.root, 'Web Excellence', 'Contrasto Colori.md');
    expect(resolveObsidianNote(fx.root, 'Web Excellence/Contrasto Colori.md')).toBe(md);
    expect(resolveObsidianNote(fx.root, md)).toBe(md);
    expect(resolveObsidianNote(fx.root, '_cuckCoDe/Plans/2026-12-12-x.md')).toBe(path.join(fx.root, '_cuckCoDe', 'Plans', '2026-12-12-x.md'));
    expect(resolveObsidianNote(fx.root, 'Programmazione/Piano Rilascio.canvas')).toBe(path.join(fx.root, 'Programmazione', 'Piano Rilascio.canvas'));
  });

  it('rejects traversal, paths outside the vault, other extensions, missing files and directories', () => {
    const cases: Array<[string | null, string, RegExp]> = [
      [fx.root, '../fuori.md', /vault attivo/],
      [fx.root, 'Web Excellence/../../x.md', /vault attivo/],
      [fx.root, path.join(outside, 'fuori.md'), /vault attivo/],
      [fx.root, '//server/share/n.md', /vault attivo/],
      [fx.root, 'Web Excellence/Contrasto Colori.md\0.png', /non valido|vault attivo/],
      [fx.root, `${SCRIPT_REL_LOCAL}`, /solo note \.md o \.canvas/],
      [fx.root, 'Web Excellence', /\.md o \.canvas/],
      [fx.root, 'Web Excellence/Non Esiste.md', /Nota non trovata/],
      [fx.root, 'Cartella.md', /Nota non trovata/],
      [fx.root, '', /non valido|vuoto/],
      [null, 'Web Excellence/Contrasto Colori.md', /Nessun vault attivo/],
    ];
    for (const [root, input, message] of cases) {
      expect(() => resolveObsidianNote(root, input), `${input}`).toThrow(message);
    }
  });

  it('builds the encoded obsidian:// URL', () => {
    const abs = path.join(fx.root, 'Web Excellence', 'Contrasto Colori.md');
    expect(obsidianOpenUrl(abs)).toBe(`obsidian://open?path=${encodeURIComponent(abs)}`);
    expect(obsidianOpenUrl(abs)).not.toMatch(/ |\\/);
  });
});

const SCRIPT_REL_LOCAL = 'Agentic Engineering/10 - Context Engineering & Memoria/vault-context.cjs';

describe('vault:openInObsidian IPC', () => {
  const register = (active: boolean) => {
    registerIpc({
      isTrustedUrl: (u: string) => u === 'app://trusted',
      vault: { isActive: () => active, getRoot: () => fx.root },
    } as unknown as IpcDeps);
    const fn = electron.handlers.get('vault:openInObsidian');
    expect(fn).toBeTypeOf('function');
    return (arg: unknown, url = 'app://trusted') => Promise.resolve(fn!({ senderFrame: { url } }, arg));
  };

  it('opens an existing vault note through shell.openExternal with the encoded URL', async () => {
    const call = register(true);
    await call('Web Excellence/Contrasto Colori.md');
    expect(electron.openExternal).toHaveBeenCalledTimes(1);
    expect(electron.openExternal).toHaveBeenCalledWith(`obsidian://open?path=${encodeURIComponent(path.join(fx.root, 'Web Excellence', 'Contrasto Colori.md'))}`);
  });

  it('rejects bad input without ever calling shell.openExternal', async () => {
    const call = register(true);
    for (const bad of ['../fuori.md', path.join(outside, 'fuori.md'), SCRIPT_REL_LOCAL, 'Web Excellence/Non Esiste.md', 42, '', null]) {
      await expect(call(bad), String(bad)).rejects.toThrow();
    }
    await expect(call('Web Excellence/Contrasto Colori.md', 'https://evil.example')).rejects.toThrow(/non autorizzato/);
    expect(electron.openExternal).not.toHaveBeenCalled();
  });

  it('refuses when no vault is active', async () => {
    const call = register(false);
    await expect(call('Web Excellence/Contrasto Colori.md')).rejects.toThrow(/Nessun vault attivo/);
    expect(electron.openExternal).not.toHaveBeenCalled();
  });
});

describe('openInObsidian', () => {
  it('awaits the injected opener with the validated URL', async () => {
    const open = vi.fn(async (_u: string) => undefined);
    await openInObsidian(fx.root, 'Web Excellence/Contrasto Colori.md', open);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^obsidian:\/\/open\?path=/));
    await expect(openInObsidian(fx.root, '../x.md', open)).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  });
});
