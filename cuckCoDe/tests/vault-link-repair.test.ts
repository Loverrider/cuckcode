import { afterAll, describe, expect, it } from 'vitest';
import type { VaultInjection, VaultTurnContext } from '../src/shared/types';
import { VaultIndex } from '../src/main/vault/indexer';
import { repairLessonLinks, repairLinksText } from '../src/main/vault/link-repair';
import { linkNotesFromTurn } from '../src/main/vault/writeback';
import { createFixtureVault, makeVaultService, manualSnapshot, type FixtureVault } from './helpers/vault-fixture';

const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));
const fresh = (extra: Record<string, string> = {}) => {
  const f = createFixtureVault(extra);
  fixtures.push(f);
  return f;
};

// Shape written by the versions before path-form links (title-form links, one of them to a draft that was never saved).
const OLD_FIX = [
  '---',
  'type: "fix"',
  'project: "demo"',
  'links: ["[[Memoria Persistente cuckCoDe]]", "[[Contrasto Colori]]", "[[Decisione  vecchio obiettivo troncato]]"]',
  '---',
  '# Fix build',
  '',
  'Vedi [[Nota Che Non Esiste|questa nota]] e [[Contrasto Colori]].',
  '',
  '## Collegamenti',
  '- [[Memoria Persistente cuckCoDe]]',
  '- [[Contrasto Colori]]',
  '- [[Decisione  vecchio obiettivo troncato]]',
  '',
].join('\n');

describe('repairLinksText', () => {
  const resolves = (t: string) => t === 'Contrasto Colori';

  it('drops unresolved links from the links list and the Collegamenti list, keeps the plain text elsewhere', () => {
    const out = repairLinksText(OLD_FIX, resolves)!;
    expect(out).toContain('links: ["[[Contrasto Colori]]"]');
    expect(out).toContain('Vedi questa nota e [[Contrasto Colori]].');
    expect(out).toContain('## Collegamenti\n- [[Contrasto Colori]]\n');
    expect(out).not.toMatch(/\[\[(Memoria Persistente|Decisione|Nota Che Non Esiste)/);
  });

  it('returns null when every link resolves, and marks an emptied Collegamenti section', () => {
    expect(repairLinksText('# A\n\n[[Contrasto Colori]]\n', resolves)).toBeNull();
    const out = repairLinksText('# A\n\n## Collegamenti\n- [[Sparita]]\n', resolves)!;
    expect(out).toBe('# A\n\n## Collegamenti\n- (nessuno)\n');
  });

  it('keeps path-form links into _cuckCoDe/ (hubs and plans the app generates) and embeds', () => {
    const raw = 'progetto: [[_cuckCoDe/Projects/App|App]] ![[immagine.png]] [[Sparita]]';
    expect(repairLinksText(raw, () => false)).toBe('progetto: [[_cuckCoDe/Projects/App|App]] ![[immagine.png]] Sparita');
  });
});

describe('repairLessonLinks on a vault', () => {
  it('rewrites only _cuckCoDe/Fixes|Decisions notes; user notes stay byte-identical even with broken links', async () => {
    const f = fresh({
      'Appunti/Mia nota.md': '# Mia nota\n\nLink rotto mio: [[Non Esiste]]\n',
      '_cuckCoDe/Fixes/2026-12-12-fix-build.md': OLD_FIX,
      '_cuckCoDe/Decisions/2026-12-12-decisione-ok.md': '# Decisione ok\n\n## Collegamenti\n- [[Contrasto Colori]]\n',
      '_cuckCoDe/Sessions/2026-12-12-p.md': '# Sessione\n\n[[Sparita]]\n',
    });
    const before = manualSnapshot(f.root);
    const index = await VaultIndex.build(f.root);
    const changed = await repairLessonLinks(f.root, index);
    expect(changed).toEqual(['_cuckCoDe/Fixes/2026-12-12-fix-build.md']);
    const fix = f.read('_cuckCoDe/Fixes/2026-12-12-fix-build.md');
    expect(fix).not.toContain('[[Memoria Persistente cuckCoDe]]');
    expect(fix).toContain('[[Contrasto Colori]]');
    expect(f.read('_cuckCoDe/Sessions/2026-12-12-p.md')).toContain('[[Sparita]]'); // archives are append-only: untouched
    expect(manualSnapshot(f.root)).toEqual(before);
    expect(await repairLessonLinks(f.root, await VaultIndex.build(f.root))).toEqual([]); // idempotent
  });
});

describe('links of the lessons the app writes', () => {
  const inj = (path: string, title: string, channel: VaultInjection['channel'] = 'quality'): VaultInjection => ({
    id: path,
    path,
    title,
    heading: null,
    channel,
    tokens: 10,
    pinned: false,
    reason: '',
  });
  const turn: VaultTurnContext = {
    turnId: 't',
    areas: [],
    totalTokens: 0,
    budget: 0,
    errorMatches: 0,
    ms: 0,
    injections: [
      inj('vault-context.cjs', 'Regole web'),
      inj('Web/Regole sito.md', 'Regole sito'),
      inj('_cuckCoDe/Memory.md', 'Memoria Persistente cuckCoDe'),
      inj('_cuckCoDe/Fixes/x.md', 'Fix x', 'errors'),
      inj('Programmazione/A.md', 'A'),
      inj('Programmazione/A.md', 'A'),
      inj('Web/B.md', 'B', 'spec'),
    ],
  };

  it('linkNotesFromTurn: vault_read notes first, then spec-channel notes; never BM25-only injections, rules, error hits, the script or _cuckCoDe/', () => {
    const read = [
      { path: 'Web/B.md', title: 'B' },
      { path: 'Kernel/K.md', title: 'K' },
    ];
    expect(linkNotesFromTurn(turn, read)).toEqual([
      { path: 'Web/B.md', title: 'B' },
      { path: 'Kernel/K.md', title: 'K' },
    ]);
    expect(linkNotesFromTurn(turn)).toEqual([{ path: 'Web/B.md', title: 'B' }]); // A was only injected by BM25
    expect(linkNotesFromTurn({ ...turn, injections: [...turn.injections, inj('Web/C.md', 'C', 'spec')] }, [], 1)).toEqual([{ path: 'Web/B.md', title: 'B' }]);
    expect(linkNotesFromTurn(null)).toEqual([]);
  });

  it('a model proposal links only notes that exist: invented titles are dropped, real ones get the path form', async () => {
    const f = fresh();
    const { vault } = await makeVaultService(f.root);
    const draft = vault.proposeNote({ category: 'Fixes', title: 'Lezione', content: 'testo', links: ['Contrasto Colori', 'Nota Inventata Dal Modello'] }, 'p');
    expect(draft?.links).toHaveLength(1);
    expect(draft?.links[0]).toMatch(/^\[\[Web Excellence\/Contrasto Colori\|.+\]\]$/);
    expect(draft?.content).not.toContain('Nota Inventata Dal Modello');
    vault.dispose();
  });
});
