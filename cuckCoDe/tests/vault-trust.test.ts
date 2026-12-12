// Trust boundaries of the Vault side: model proposals are never verified fixes, _cuckCoDe/ is never auto-injected as quality
// context, vault_read warns on proposals, drafts carry their provenance, only whitelisted notes can be overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SecurityError } from '../src/main/agent/security';
import { errorSignature, lookupError, type FixedEvent } from '../src/main/vault/error-memory';
import { buildInjection } from '../src/main/vault/injector';
import { VaultIndex } from '../src/main/vault/indexer';
import { parseFrontmatter, fmList, fmString } from '../src/main/vault/markdown';
import {
  isManagedNotePath,
  LEGACY_MEMORY_REL,
  MEMORY_MOC_REL,
  MEMORY_PREFS_REL,
  removeLegacyMemoryMirror,
  writeManagedNote,
} from '../src/main/vault/vault-paths';
import { buildDecisionDraft, buildFixDraft, buildProposalDraft } from '../src/main/vault/writeback';
import { UNVERIFIED_NOTE_WARNING } from '../src/main/vault/vault-service';
import { createFixtureVault, makeVaultService, manualSnapshot, type FixtureVault } from './helpers/vault-fixture';

const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));
const fresh = (extra: Record<string, string> = {}) => {
  const f = createFixtureVault(extra);
  fixtures.push(f);
  return f;
};

const TS_ERROR = 'error TS2322: Type string is not assignable to type number';
const sig = errorSignature(TS_ERROR)!;
const fixNote = (type: string, extraFm: string[] = []) =>
  [
    '---',
    `type: ${type}`,
    ...extraFm,
    `error_key: ${sig.key}`,
    `error_signature: ${JSON.stringify(sig.text)}`,
    'root_cause: "causa inventata dal modello"',
    'verified_fix: "fix inventato dal modello"',
    '---',
    '# Fix TS2322',
    `Dettagli: ${sig.text}`,
  ].join('\n');

describe('quality channel', () => {
  it('never auto-injects anything under _cuckCoDe/ (memory notes, decisions, fixes, sessions)', async () => {
    const f = fresh({
      'Programmazione/Flusso Reale.md': '# Flusso Reale\nflussoparola nota scritta a mano.\n',
      '_cuckCoDe/Preferenze.md': '# Preferenze\nflussoparola preferenza del modello.\n',
      '_cuckCoDe/Projects/App.md': '# App\nflussoparola hub.\n',
      '_cuckCoDe/Decisions/2026-01-01-d.md': '# Decisione\nflussoparola decisione.\n',
      '_cuckCoDe/Fixes/2026-01-01-f.md': '# Fix\nflussoparola fix.\n',
    });
    const index = await VaultIndex.build(f.root);
    const r = buildInjection({ turnId: 'q', prompt: 'flussoparola', areas: ['codice'], index, budget: 2400 });
    const paths = r.context.injections.map((i) => i.path);
    expect(paths).toContain('Programmazione/Flusso Reale.md');
    expect(paths.filter((p) => p.startsWith('_cuckCoDe/'))).toEqual([]);
  });
});

describe('error memory ignores model proposals', () => {
  it('a proposal (type: proposal / fonte: modello) in Fixes is never a verified fix, a real fix card still is', async () => {
    const f = fresh({ '_cuckCoDe/Fixes/2026-01-01-proposta.md': fixNote('proposal') });
    expect(lookupError(await VaultIndex.build(f.root), sig)).toBeNull();

    const f2 = fresh({ '_cuckCoDe/Fixes/2026-01-01-forgiata.md': fixNote('fix', ['fonte: modello']) });
    expect(lookupError(await VaultIndex.build(f2.root), sig)).toBeNull();

    const f3 = fresh({
      '_cuckCoDe/Fixes/2026-01-01-proposta.md': fixNote('proposal'),
      '_cuckCoDe/Fixes/2026-01-02-vera.md': fixNote('fix', ['fonte: verificato']),
    });
    const m = lookupError(await VaultIndex.build(f3.root), sig);
    expect(m?.path).toBe('_cuckCoDe/Fixes/2026-01-02-vera.md');
    expect(m?.kind).toBe('key');
  });

  it('the BM25 fallback skips proposals and the generated memory notes too', async () => {
    const body = `${sig.text} spiegazione lunga del problema di tipo`;
    const f = fresh({
      '_cuckCoDe/Fixes/2026-01-01-proposta.md': `---\ntype: proposal\nfonte: modello\n---\n# P\n${body}\n`,
      '_cuckCoDe/Preferenze.md': `# Preferenze\n- **[fact]** ${body} ^m-0123abcd\n`,
      '_cuckCoDe/Projects/App.md': `# App\n${body}\n`,
    });
    expect(lookupError(await VaultIndex.build(f.root), sig)).toBeNull();
    const ok = fresh({ 'Programmazione/Errori.md': `# Errori\n${body}\n` });
    expect(lookupError(await VaultIndex.build(ok.root), sig)?.kind).toBe('bm25');
  });
});

describe('vault_read warning', () => {
  it('starts with the unverified warning for type: proposal / fonte: modello notes only', async () => {
    const f = fresh({
      '_cuckCoDe/Fixes/p1.md': '---\ntype: proposal\n---\n# P1\ncorpo uno\n',
      '_cuckCoDe/Fixes/p2.md': '---\ntype: fix\nfonte: modello\n---\n# P2\ncorpo due\n\n## Parte\ntesto\n',
      '_cuckCoDe/Fixes/ok.md': '---\ntype: fix\nfonte: verificato\n---\n# OK\ncorpo tre\n',
    });
    const { vault } = await makeVaultService(f.root);
    for (const rel of ['_cuckCoDe/Fixes/p1.md', '_cuckCoDe/Fixes/p2.md']) {
      const out = await vault.toolRead(rel);
      expect(out.split('\n')[0]).toBe(UNVERIFIED_NOTE_WARNING);
      expect(out.split('\n')[1]).toMatch(/^Nota: /);
    }
    expect((await vault.toolRead('_cuckCoDe/Fixes/p2.md', 'Parte')).split('\n')[0]).toBe(UNVERIFIED_NOTE_WARNING);
    expect((await vault.toolRead('_cuckCoDe/Fixes/ok.md')).startsWith('Nota: ')).toBe(true);
    expect((await vault.toolRead('Programmazione/Gestione Errori TypeScript.md')).startsWith('Nota: ')).toBe(true);
  });
});

describe('draft provenance', () => {
  const fixedEvent = (): FixedEvent => ({
    signature: sig,
    command: 'npm run build',
    failureOutput: TS_ERROR,
    successOutput: 'ok',
    edits: [{ file: 'src/a.ts', added: 1, deleted: 1 }],
    ts: Date.now(),
  });

  it('proposals say fonte: modello; fixes and decisions say fonte: verificato and link their project hub', () => {
    const p = buildProposalDraft({ category: 'Fixes', title: 'Idea', content: 'testo', linkNotes: [], project: 'App' });
    expect(fmString(parseFrontmatter(p.content).data, 'fonte')).toBe('modello');
    expect(fmString(parseFrontmatter(p.content).data, 'type')).toBe('proposal');

    const fx = buildFixDraft({ fixed: fixedEvent(), rootCause: 'a', verifiedFix: 'b', project: 'App', projectHub: 'App (ab12)', stack: [], linkNotes: [] });
    const fm = parseFrontmatter(fx.content).data;
    expect(fmString(fm, 'fonte')).toBe('verificato');
    expect(fmString(fm, 'progetto')).toBe('[[_cuckCoDe/Projects/App (ab12)|App]]');
    expect(fmList(fm, 'tags')).toEqual(['cuckcode', 'cuckcode/fix']);
    expect(fmString(fm, 'project')).toBe('App'); // legacy field kept

    const dc = buildDecisionDraft({ goal: 'Fai X', todos: [], files: [], verifications: [], project: 'App', linkNotes: [] });
    const dm = parseFrontmatter(dc.content).data;
    expect(fmString(dm, 'fonte')).toBe('verificato');
    expect(fmString(dm, 'progetto')).toBe('[[_cuckCoDe/Projects/App|App]]');
    expect(fmList(dm, 'tags')).toEqual(['cuckcode', 'cuckcode/decisione']);
  });
});

describe('writeManagedNote / legacy mirror', () => {
  it('only the whitelisted notes can be overwritten; unchanged content is not rewritten; no tmp file is left', async () => {
    const f = fresh();
    const before = manualSnapshot(f.root);
    for (const bad of [
      '_cuckCoDe/Fixes/2026-01-01-x.md',
      '_cuckCoDe/Decisions/x.md',
      '_cuckCoDe/Sessions/x.md',
      '_cuckCoDe/Projects/sub/x.md',
      '_cuckCoDe/Projects/.hidden.md',
      '_cuckCoDe/Projects/a:b.md',
      '_cuckCoDe/Memory.md',
      '_cuckCoDe/Projects.md',
      'Programmazione/Gestione Errori TypeScript.md',
      '../fuori.md',
      '_cuckCoDe/Projects/../Fixes/x.md',
    ]) {
      expect(isManagedNotePath(bad)).toBe(false);
      await expect(writeManagedNote(f.root, bad, 'x')).rejects.toBeInstanceOf(SecurityError);
    }
    expect(f.exists('_cuckCoDe/Fixes/2026-01-01-x.md')).toBe(false);

    for (const rel of [MEMORY_MOC_REL, MEMORY_PREFS_REL, '_cuckCoDe/Projects/App (ab12).md']) {
      expect(isManagedNotePath(rel)).toBe(true);
      expect(await writeManagedNote(f.root, rel, 'uno\n')).toBe(true);
      const mtime = fs.statSync(path.join(f.root, ...rel.split('/'))).mtimeMs;
      expect(await writeManagedNote(f.root, rel, 'uno\n')).toBe(false); // identical: untouched
      expect(await writeManagedNote(f.root, rel, 'uno\r\n')).toBe(false); // same note with CRLF: untouched
      expect(fs.statSync(path.join(f.root, ...rel.split('/'))).mtimeMs).toBe(mtime);
      expect(await writeManagedNote(f.root, rel, 'due\n')).toBe(true);
      expect(f.read(rel)).toBe('due\n');
    }
    expect(fs.readdirSync(path.join(f.root, '_cuckCoDe', 'Projects')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(manualSnapshot(f.root)).toEqual(before);
  });

  it('removes _cuckCoDe/Memory.md only when its frontmatter says type: memory', async () => {
    const f = fresh({ [LEGACY_MEMORY_REL]: '---\ntype: memory\ntitle: "Memoria"\n---\n# Memoria\n' });
    expect(await removeLegacyMemoryMirror(f.root)).toBe(true);
    expect(f.exists(LEGACY_MEMORY_REL)).toBe(false);
    const g = fresh({ [LEGACY_MEMORY_REL]: '# Una mia nota\nnon è il mirror\n' });
    expect(await removeLegacyMemoryMirror(g.root)).toBe(false);
    expect(g.exists(LEGACY_MEMORY_REL)).toBe(true);
    expect(await removeLegacyMemoryMirror(fresh().root)).toBe(false);
  });
});

describe('vault note usage counting', () => {
  it('reports the non-_cuckCoDe notes injected in a turn and opened with vault_read', async () => {
    const f = fresh({ '_cuckCoDe/Fixes/f.md': '# Fix\ncorpo\n' });
    const used: string[][] = [];
    const { vault } = await makeVaultService(f.root, {}, { root: null, mainWorktree: null }, { onNotesUsed: (p) => used.push(p) });
    await vault.prepareTurn({ prompt: 'migliora il contrasto dei colori dei pulsanti', modifyingCode: true });
    expect(used.length).toBeGreaterThan(0);
    expect(used.flat().every((p) => !p.startsWith('_cuckCoDe/'))).toBe(true);
    expect(used.flat()).toContain('Web Excellence/Contrasto Colori.md');
    used.length = 0;
    await vault.toolRead('Web Excellence/Contrasto Colori.md');
    expect(used).toEqual([['Web Excellence/Contrasto Colori.md']]);
    used.length = 0;
    await vault.toolRead('_cuckCoDe/Fixes/f.md');
    expect(used).toEqual([]);
  });
});
