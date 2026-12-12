import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';
import { parseFrontmatter } from '../src/main/vault/markdown';
import { noteBelongsToProject } from '../src/main/vault/memory-notes';
import { isManagedNotePath, isPlanNotePath, writeManagedNote, writeNewNote } from '../src/main/vault/vault-paths';
import {
  buildGoalNote,
  buildPlanNote,
  extractPlanSection,
  goalNoteBase,
  planLinksIn,
  planNoteBase,
  planTitleFrom,
  renderPlanOutcome,
  setPlanOutcome,
  setPlanState,
} from '../src/main/vault/work-notes';

const NOW = new Date(2026, 11, 12, 9, 5, 0);

const plan = (over: Partial<Parameters<typeof buildPlanNote>[0]> = {}) =>
  buildPlanNote({
    plan: '1. Leggi `src/a.ts`\n2. Esegui i test',
    title: 'Aggiungi il login',
    project: 'demo',
    hub: 'demo',
    chatId: 'chat-123',
    now: NOW,
    notes: [{ path: 'Web Excellence/Contrasto Colori.md', title: 'Contrasto Colori' }],
    ...over,
  });

describe('plan note whitelist', () => {
  it('accepts only _cuckCoDe/Plans/<date>-<slug>.md with a strict slug', () => {
    for (const ok of ['_cuckCoDe/Plans/2026-12-12-aggiungi-il-login.md', '_cuckCoDe/Plans/2026-12-12-x-2.md', '_cuckCoDe/Plans/2026-12-12-a.md']) {
      expect(isPlanNotePath(ok)).toBe(true);
      expect(isManagedNotePath(ok)).toBe(true);
    }
    for (const bad of [
      '_cuckCoDe/Plans/../Projects/x.md',
      '_cuckCoDe/Plans/sub/2026-12-12-x.md',
      '_cuckCoDe/Plans/2026-12-12-X.md',
      '_cuckCoDe/Plans/2026-12-12-a b.md',
      '_cuckCoDe/Plans/2026-12-12-x.txt',
      '_cuckCoDe/Plans/2026-12-12-.md',
      '_cuckCoDe/Plans/2026-12-12--x.md',
      '_cuckCoDe/Plans/x.md',
      '_cuckCoDe/Plans/2026-12-12-' + 'a'.repeat(80) + '.md',
      'Plans/2026-12-12-x.md',
    ]) {
      expect(isPlanNotePath(bad), bad).toBe(false);
      expect(isManagedNotePath(bad), bad).toBe(false);
    }
  });
});

describe('buildPlanNote', () => {
  it('has the frontmatter, hint and sections of the contract, with the plan verbatim', () => {
    const md = plan();
    const { data, body } = parseFrontmatter(md);
    expect(data).toMatchObject({ tipo: 'piano', stato: 'bozza', fonte: 'modello', chat: 'chat-123' });
    expect(data.tags).toEqual(['cuckcode', 'cuckcode/piano', 'progetto/demo']);
    expect(String(data.creato)).toBe(NOW.toISOString());
    // the hub matches it through the same rule it uses for Decisions / Goals
    expect(noteBelongsToProject(data, 'demo', 'demo')).toBe(true);
    expect(body).toContain('# Piano — Aggiungi il login');
    expect(body).toMatch(/^> .*Obsidian.*\/approve/m);
    expect(extractPlanSection(md)).toBe('1. Leggi `src/a.ts`\n2. Esegui i test');
    expect(md).toContain('## Note del vault usate\n\n- [[Web Excellence/Contrasto Colori|Contrasto Colori]]');
    expect(md).toMatch(/## Esito\n\n_in attesa_\n$/);
  });

  it('omits the vault-notes section when none was used and dedupes repeated notes', () => {
    expect(plan({ notes: [] })).not.toContain('Note del vault usate');
    const twice = plan({ notes: [{ path: 'A/x.md', title: 'x' }, { path: 'A/x.md', title: 'x' }] });
    expect(twice.match(/\[\[A\/x\|x\]\]/g)).toHaveLength(1);
  });

  it('keeps `## ` headings of the plan from cutting the section (demoted to ###, code fences untouched)', () => {
    const md = plan({ plan: '## Fase 1\nfai A\n```md\n## nel codice\n```\n## Fase 2\nfai B' });
    expect(extractPlanSection(md)).toBe('### Fase 1\nfai A\n```md\n## nel codice\n```\n### Fase 2\nfai B');
  });

  it('names the file YYYY-MM-DD-<slug> and derives a <=80 char title from the /plan request', () => {
    expect(planNoteBase(NOW, 'Aggiungi il login!')).toBe('2026-12-12-aggiungi-il-login');
    const t = planTitleFrom('  /plan   ' + 'parola '.repeat(30) + '\nsecondo rigo');
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.startsWith('parola parola')).toBe(true);
    expect(planTitleFrom('')).toBe('Piano senza titolo');
  });
});

describe('plan note editing', () => {
  it('extractPlanSection: null when missing, empty string when empty, stops at the next ## heading', () => {
    expect(extractPlanSection('# solo titolo\ntesto')).toBeNull();
    expect(extractPlanSection('## Piano\n\n## Esito\nx')).toBe('');
    expect(extractPlanSection('## Piano\n\npasso 1\n### sotto\npasso 2\n\n## Altro\nfuori')).toBe('passo 1\n### sotto\npasso 2');
  });

  it('setPlanState rewrites only the stato line and keeps every other byte (also with CRLF)', () => {
    const md = plan();
    const next = setPlanState(md, 'approvato');
    expect(next).toBe(md.replace('stato: bozza', 'stato: approvato'));
    const crlf = md.replace(/\n/g, '\r\n');
    expect(setPlanState(crlf, 'eseguito')).toBe(crlf.replace('stato: bozza', 'stato: eseguito'));
    expect(setPlanState('# senza frontmatter\nstato: bozza', 'eseguito')).toBe('# senza frontmatter\nstato: bozza');
    // a `stato:` line in the body is never touched
    const bodyOnly = md.replace('stato: bozza\n', '') + '\nstato: bozza\n';
    expect(setPlanState(bodyOnly, 'eseguito')).toBe(bodyOnly);
  });

  it('setPlanOutcome replaces only the Esito body and never touches the Piano body', () => {
    const md = plan();
    const outcome = renderPlanOutcome({ state: 'eseguito', date: '2026-12-12 10:00', files: ['src/a.ts'], commands: ['npm test'] });
    const next = setPlanOutcome(md, outcome);
    expect(next).not.toContain('_in attesa_');
    expect(next).toContain('- File toccati: `src/a.ts`');
    expect(next).toContain('- Verifiche riuscite (exit 0): `npm test`');
    expect(extractPlanSection(next)).toBe(extractPlanSection(md));
    expect(next.slice(0, next.indexOf('## Esito'))).toBe(md.slice(0, md.indexOf('## Esito')));
    // the section is appended when the user deleted it
    const noEsito = md.slice(0, md.indexOf('## Esito'));
    expect(setPlanOutcome(noEsito, outcome)).toContain('## Esito');
  });
});

describe('goal note', () => {
  const base = {
    reportMarkdown: '# Report /goal\n\nEsito: completato\n',
    project: 'demo',
    hub: 'demo',
    reportPath: 'C:\\ws\\.cuckcode\\reports\\goal-1.md',
    plans: ['_cuckCoDe/Plans/2026-12-12-x.md'],
    lessons: ['_cuckCoDe/Decisions/2026-12-12-decisione.md', '_cuckCoDe/Fixes/2026-12-12-fix.md'],
  } as const;

  it('frontmatter, report body and Collegamenti; fonte verificato only for done', () => {
    const done = buildGoalNote({ ...base, phase: 'done' });
    const { data, body } = parseFrontmatter(done);
    expect(data).toMatchObject({ tipo: 'goal', esito: 'done', fonte: 'verificato', report: 'C:\\ws\\.cuckcode\\reports\\goal-1.md' });
    expect(data.tags).toEqual(['cuckcode', 'cuckcode/goal', 'progetto/demo']);
    expect(noteBelongsToProject(data, 'demo', 'demo')).toBe(true);
    expect(body).toContain('# Report /goal');
    expect(body).toContain('## Collegamenti');
    expect(body).toContain('[[_cuckCoDe/Projects/demo|demo]]');
    expect(body).toContain('- Piano: [[_cuckCoDe/Plans/2026-12-12-x|');
    expect(body).toContain('- Decisione: [[_cuckCoDe/Decisions/2026-12-12-decisione|');
    expect(body).toContain('- Fix: [[_cuckCoDe/Fixes/2026-12-12-fix|');
    for (const phase of ['blocked', 'stopped', 'max_cycles'] as const) {
      expect(parseFrontmatter(buildGoalNote({ ...base, phase })).data.fonte).toBe('modello');
    }
  });

  it('names the file YYYY-MM-DD-HHMM-<slug>; planLinksIn keeps only valid plan note links', () => {
    expect(goalNoteBase(NOW, 'Migliora il login')).toBe('2026-12-12-0905-migliora-il-login');
    const text = 'Segui [[_cuckCoDe/Plans/2026-12-12-x|il piano]] e [[_cuckCoDe/Plans/2026-12-12-x.md]] e [[_cuckCoDe/Plans/../evil]] e [[Altra nota]]';
    expect(planLinksIn(text)).toEqual(['_cuckCoDe/Plans/2026-12-12-x.md']);
  });
});

describe('writing plan notes to a vault', () => {
  let fx: FixtureVault | null = null;
  afterEach(() => fx?.cleanup());

  it('writeNewNote creates Plans/ exclusively (-2 on collision); writeManagedNote only rewrites whitelisted plan paths', async () => {
    fx = createFixtureVault();
    const a = await writeNewNote(fx.root, 'Plans', '2026-12-12-x', 'uno');
    const b = await writeNewNote(fx.root, 'Plans', '2026-12-12-x', 'due');
    expect([a, b]).toEqual(['_cuckCoDe/Plans/2026-12-12-x.md', '_cuckCoDe/Plans/2026-12-12-x-2.md']);
    expect(fx.read(a)).toBe('uno');
    expect(await writeManagedNote(fx.root, a, 'nuovo')).toBe(true);
    expect(await writeManagedNote(fx.root, a, 'nuovo')).toBe(false); // unchanged: no rewrite
    await expect(writeManagedNote(fx.root, '_cuckCoDe/Plans/Maiuscola.md', 'x')).rejects.toThrow(/non gestita/);
    await expect(writeManagedNote(fx.root, '_cuckCoDe/Plans/../Fixes/2026-12-12-x.md', 'x')).rejects.toThrow(/non gestita/);
    await expect(writeManagedNote(fx.root, 'Web Excellence/Contrasto Colori.md', 'x')).rejects.toThrow(/non gestita/);
    await expect(writeNewNote(fx.root, 'Altro' as never, 'x', 'x')).rejects.toThrow(/Categoria non valida/);
    expect(fs.readdirSync(path.join(fx.root, '_cuckCoDe', 'Plans')).sort()).toEqual(['2026-12-12-x-2.md', '2026-12-12-x.md']);
  });
});
