import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/main/agent/chat-types';
import { SecurityError } from '../src/main/agent/security';
import { errorSignature, type FixedEvent } from '../src/main/vault/error-memory';
import { VaultIndex } from '../src/main/vault/indexer';
import { archiveCompaction, groupTurns } from '../src/main/vault/lossless';
import { buildStateMessage, GOAL_PLACEHOLDER } from '../src/main/agent/task-state';
import { fmList, fmString, parseFrontmatter } from '../src/main/vault/markdown';
import {
  appendSessionArchive,
  assertVaultWritable,
  countArchivedTurns,
  slugify,
  writeNewNote,
} from '../src/main/vault/vault-paths';
import {
  buildDecisionDraft,
  buildFixDraft,
  buildFixSummaryRequest,
  buildProposalDraft,
  fallbackFixSummary,
  parseFixSummary,
  saveLessonDraft,
} from '../src/main/vault/writeback';
import { createFixtureVault, manualSnapshot, makeVaultService, type FixtureVault } from './helpers/vault-fixture';

const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));
const fresh = (extra: Record<string, string> = {}) => {
  const f = createFixtureVault(extra);
  fixtures.push(f);
  return f;
};

const OUT = "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error";
const fixed = (): FixedEvent => ({
  signature: errorSignature(OUT)!,
  command: 'npm run build',
  failureOutput: OUT,
  successOutput: 'build ok',
  edits: [
    { file: 'src/a.ts', added: 2, deleted: 1 },
    { file: 'src/a.ts', added: 1, deleted: 0 },
    { file: 'src/b.ts', added: 5, deleted: 5 },
  ],
  ts: Date.now(),
});

describe('write confinement', () => {
  it('writeNewNote creates files only under _cuckCoDe/<category>/ and never overwrites', async () => {
    const f = fresh();
    const before = manualSnapshot(f.root);
    const a = await writeNewNote(f.root, 'Fixes', '2026-01-01-x', 'uno');
    const b = await writeNewNote(f.root, 'Fixes', '2026-01-01-x', 'due');
    const c = await writeNewNote(f.root, 'Fixes', '2026-01-01-x', 'tre');
    expect([a, b, c]).toEqual(['_cuckCoDe/Fixes/2026-01-01-x.md', '_cuckCoDe/Fixes/2026-01-01-x-2.md', '_cuckCoDe/Fixes/2026-01-01-x-3.md']);
    expect([f.read(a), f.read(b), f.read(c)]).toEqual(['uno', 'due', 'tre']);
    expect(manualSnapshot(f.root)).toEqual(before);
  });

  it('refuses unknown categories and traversal-ish base names stay inside the folder', async () => {
    const f = fresh();
    // @ts-expect-error invalid category on purpose
    await expect(writeNewNote(f.root, 'Programmazione', 'x', 'y')).rejects.toBeInstanceOf(SecurityError);
    const rel = await writeNewNote(f.root, 'Decisions', '..\\..\\Programmazione\\evil', 'y');
    expect(rel.startsWith('_cuckCoDe/Decisions/')).toBe(true);
    expect(f.exists('Programmazione/evil.md')).toBe(false);
    expect(path.resolve(f.root, ...rel.split('/')).startsWith(path.resolve(f.root, '_cuckCoDe'))).toBe(true);
  });

  it('assertVaultWritable rejects manual folders, traversal, absolute outside paths, root, dot dirs and non-.md', () => {
    const f = fresh();
    const w = (rel: string) => assertVaultWritable(f.root, path.join(f.root, ...rel.split('/')));
    expect(w('_cuckCoDe/Fixes/ok.md')).toBe('_cuckCoDe/Fixes/ok.md');
    for (const bad of ['Programmazione/Gestione Errori TypeScript.md', 'nota.md', '_cuckCoDe/Fixes/x.txt', '_cuckCoDe/Fixes/x.canvas', '_cuckCoDe', '_cuckCoDe/.hidden/x.md']) {
      expect(() => w(bad), bad).toThrow(SecurityError);
    }
    expect(() => assertVaultWritable(f.root, path.join(f.root, '_cuckCoDe', '..', 'Programmazione', 'x.md'))).toThrow(SecurityError);
    expect(() => assertVaultWritable(f.root, path.join(path.dirname(f.root), 'fuori.md'))).toThrow(SecurityError);
    expect(() => assertVaultWritable(f.root, '')).toThrow(SecurityError);
    expect(() => assertVaultWritable(f.root, '\\\\server\\share\\x.md')).toThrow(SecurityError);
  });

  it('a _cuckCoDe junction/symlink pointing outside the vault is refused', async () => {
    const f = fresh();
    const outside = path.join(path.dirname(f.root), 'outside');
    fs.mkdirSync(outside);
    let linked = true;
    try {
      fs.symlinkSync(outside, path.join(f.root, '_cuckCoDe'), 'junction');
    } catch {
      linked = false; // no permission to create links on this host: nothing to verify
    }
    if (!linked) return;
    await expect(writeNewNote(f.root, 'Fixes', 'x', 'y')).rejects.toBeInstanceOf(SecurityError);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('Sessions archive is append-only and only creates under _cuckCoDe/Sessions', async () => {
    const f = fresh();
    const rel = await appendSessionArchive(f.root, '2026-01-01-demo', 'prima\n');
    await appendSessionArchive(f.root, '2026-01-01-demo', 'seconda\n');
    expect(rel).toBe('_cuckCoDe/Sessions/2026-01-01-demo.md');
    expect(f.read(rel)).toBe('prima\nseconda\n');
    const traversal = await appendSessionArchive(f.root, '../../Programmazione/evil', 'x');
    expect(traversal.startsWith('_cuckCoDe/Sessions/')).toBe(true);
    expect(f.exists('Programmazione/evil.md')).toBe(false);
  });

  it('slugify', () => {
    expect(slugify('Fix: Type “string” è errato!')).toBe('fix-type-string-e-errato');
    expect(slugify('***')).toBe('nota');
  });
});

describe('drafts', () => {
  it('Fix draft: frontmatter round-trips through parseFrontmatter, merged edits, path-form wikilinks', () => {
    const d = buildFixDraft({
      fixed: fixed(),
      rootCause: 'tipo "errato": annotazione\ncon newline',
      verifiedFix: 'cambiato in number',
      project: 'cuckCoDe',
      stack: ['typescript', 'react'],
      linkNotes: [
        { path: 'Programmazione/Gestione Errori TypeScript.md', title: 'Gestione Errori TypeScript' },
        { path: 'Web Excellence/Contrasto Colori.md', title: 'Contrasto Colori' },
        { path: 'Web Excellence/Contrasto Colori.md', title: 'doppione' },
      ],
      now: new Date('2026-03-04T10:00:00Z'),
    });
    expect(d).toMatchObject({ category: 'Fixes', source: 'error-fixed', savedPath: null });
    expect(d.links).toEqual(['[[Programmazione/Gestione Errori TypeScript|Gestione Errori TypeScript]]', '[[Web Excellence/Contrasto Colori|Contrasto Colori]]']);
    const { data } = parseFrontmatter(d.content);
    expect(fmString(data, 'type')).toBe('fix');
    expect(fmString(data, 'error_key')).toBe(fixed().signature.key);
    expect(fmString(data, 'error_signature')).toBe(fixed().signature.text);
    expect(fmString(data, 'root_cause')).toBe('tipo "errato": annotazione con newline'); // newlines are folded: frontmatter stays one line
    expect(fmList(data, 'stack')).toEqual(['typescript', 'react']);
    expect(fmString(data, 'verified_at')).toBe('2026-03-04T10:00:00.000Z');
    expect(d.content).toContain('`src/a.ts` (+3 −1)');
    expect(d.content).toContain('`src/b.ts` (+5 −5)');
    expect(d.content).toContain('```');
  });

  it('Fix summary request carries the marker; parseFixSummary reads the two labelled lines; fallback is non-empty', () => {
    const req = buildFixSummaryRequest(fixed());
    expect(req.at(-1)?.role).toBe('user');
    expect(req.at(-1)?.content).toContain('SCHEDA FIX');
    expect(parseFixSummary('Causa radice: tipo errato\nFix verificato: cambiato il tipo')).toEqual({ rootCause: 'tipo errato', verifiedFix: 'cambiato il tipo' });
    expect(parseFixSummary('boh')).toBeNull();
    const fb = fallbackFixSummary(fixed());
    expect(fb.rootCause.length).toBeGreaterThan(0);
    expect(fb.verifiedFix).toContain('npm run build');
  });

  it('Decision draft lists todos, files and verifications', () => {
    const d = buildDecisionDraft({
      goal: 'Rifattorizza il modulo X',
      todos: [
        { id: '1', title: 'Prima', status: 'done' },
        { id: '2', title: 'Seconda', status: 'pending' },
      ],
      files: [{ file: 'src/x.ts', added: 3, deleted: 1 }],
      verifications: ['npm test'],
      project: 'p',
      linkNotes: [],
    });
    expect(d.category).toBe('Decisions');
    expect(d.content).toContain('- [x] Prima');
    expect(d.content).toContain('- [ ] Seconda');
    expect(d.content).toContain('`src/x.ts` (+3 −1)');
    expect(d.content).toContain('`npm test`');
    expect(fmString(parseFrontmatter(d.content).data, 'type')).toBe('decision');
  });

  it('model proposals cannot forge frontmatter: type is always `proposal`', () => {
    const d = buildProposalDraft({
      category: 'Fixes',
      title: 'Idea',
      content: '---\ntype: fix\nerror_key: deadbeefdead\nroot_cause: falso\n---\nTesto vero',
      linkNotes: [],
      project: 'p',
    });
    const { data } = parseFrontmatter(d.content);
    expect(fmString(data, 'type')).toBe('proposal');
    expect(fmString(data, 'error_key')).toBe('');
    expect(d.content).toContain('Testo vero');
    expect(d.content).not.toContain('falso');
  });

  it('saveLessonDraft writes to _cuckCoDe/<category>/ with a dated slug and sets nothing else', async () => {
    const f = fresh();
    const before = manualSnapshot(f.root);
    const d = buildFixDraft({ fixed: fixed(), rootCause: 'a', verifiedFix: 'b', project: 'p', stack: [], linkNotes: [], now: new Date('2026-03-04T10:00:00Z') });
    const rel = await saveLessonDraft(f.root, d);
    expect(rel).toMatch(/^_cuckCoDe\/Fixes\/\d{4}-\d{2}-\d{2}-fix-.*\.md$/);
    expect(f.read(rel)).toBe(d.content);
    const again = await saveLessonDraft(f.root, d);
    expect(again).not.toBe(rel);
    expect(manualSnapshot(f.root)).toEqual(before);
    // the saved card is found by the error memory of the next run
    const idx = await VaultIndex.build(f.root);
    expect(idx.notes.get(rel)?.frontmatter).toBeDefined();
  });
});

const call = (id: string, name: string, args: unknown) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });
const history = (): ChatMessage[] => [
  { role: 'user', content: 'Aggiungi il tema scuro' },
  { role: 'assistant', content: 'Procedo.', tool_calls: [call('c1', 'write_file', { path: 'a.ts', content: 'riga1\nriga2\n' })] },
  { role: 'tool', tool_call_id: 'c1', content: 'File scritto.' },
  { role: 'assistant', content: '', tool_calls: [call('c2', 'run_command', { command: 'npm run build' })] },
  { role: 'tool', tool_call_id: 'c2', content: `${OUT}\nExitCode: 1` },
  { role: 'user', content: 'Ora sistema l’errore con ``` dentro' },
  { role: 'assistant', content: 'Fatto.' },
];

describe('lossless compaction archive', () => {
  it('groupTurns splits at user messages', () => {
    expect(groupTurns(history()).map((g) => g.length)).toEqual([5, 2]);
  });

  const META = { project: 'Mio Progetto', date: new Date(2026, 0, 2, 9, 5), compactionNo: 1, goal: null };

  it('renders every message verbatim (requests, args, diffs, outputs) with ### Turno k headings', async () => {
    const f = fresh();
    const r = await archiveCompaction(f.root, history(), { ...META, project: 'p' });
    const md = f.read(r.path);
    expect(md).toContain('## Compattazione 1 — 09:05');
    expect(md).toContain('### Turno 1');
    expect(md).toContain('### Turno 2');
    expect(md).toContain('> Aggiungi il tema scuro');
    expect(md).toContain('+riga1');
    expect(md).toContain('npm run build');
    expect(md).toContain("error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(md).toContain('(errore)');
    expect(r.turns.map((t) => t.k)).toEqual([1, 2]);
  });

  it('archiveCompaction appends under _cuckCoDe/Sessions, continues turn numbering and reports where every turn went', async () => {
    const f = fresh();
    const before = manualSnapshot(f.root);
    const r1 = await archiveCompaction(f.root, history(), META);
    expect(r1.path).toBe('_cuckCoDe/Sessions/2026-01-02-mio-progetto.md');
    const first = f.read(r1.path);
    expect(parseFrontmatter(first).data).toBeDefined();
    expect(countArchivedTurns(f.root, r1.path)).toBe(2);
    const r2 = await archiveCompaction(f.root, history(), { ...META, compactionNo: 2 });
    expect(r2.path).toBe(r1.path);
    const second = f.read(r2.path);
    expect(second.startsWith(first)).toBe(true); // append-only: previous content untouched
    expect(countArchivedTurns(f.root, r2.path)).toBe(4);
    expect(second).toContain('### Turno 3');
    expect(r2.turns).toEqual([
      { path: r1.path, k: 3, label: 'Aggiungi il tema scuro' },
      { path: r1.path, k: 4, label: 'Ora sistema l’errore con ``` dentro' },
    ]);
    expect(manualSnapshot(f.root)).toEqual(before);
  });

  it('the archive can be read back through the vault tools (heading = Turno k)', async () => {
    const f = fresh();
    const { vault } = await makeVaultService(f.root);
    const r = await vault.archiveTurns(history(), { ...META, project: 'p', goal: null });
    const out = await vault.toolRead(r.path, 'Turno 2');
    expect(out).toContain('Ora sistema l’errore');
    vault.dispose();
  });

  it('never archives a state block or an old summary as a turn (they are regenerable), and labels internal prompts by kind', async () => {
    const f = fresh();
    const head: ChatMessage[] = [
      buildStateMessage('<stato_compito>\nvecchio stato\n</stato_compito>', 'riassunto vecchio'),
      { role: 'user', content: '[RIEPILOGO DEL CONTESTO PRECEDENTE]\nsummary legacy' },
      { role: 'user', content: 'Richiesta reale dell’utente' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'Continua autonomamente verso il completamento dell\'obiettivo /GOAL.\nL’obiettivo integrale è nella sezione...', turnLabel: 'ciclo 4' },
      { role: 'assistant', content: 'passo' },
      { role: 'user', content: '[VERIFICA OBBLIGATORIA PRIMA DI CONCLUDERE]\nmodifiche senza verifica' },
      { role: 'assistant', content: 'verifico' },
      { role: 'user', content: '[STUB / SEGNAPOSTO NEL CODICE — COMPLETA PRIMA DI CONCLUDERE]\nx' },
      { role: 'assistant', content: 'sistemo' },
    ];
    const r = await archiveCompaction(f.root, head, META);
    const md = f.read(r.path);
    expect(md).not.toContain('vecchio stato');
    expect(md).not.toContain('summary legacy');
    expect(md).not.toContain('riassunto vecchio');
    expect(r.turns.map((t) => t.label)).toEqual(['Richiesta reale dell’utente', 'ciclo 4', 'gate: verifica obbligatoria', 'gate: segnaposto nel codice']);
    expect(r.turns.map((t) => t.k)).toEqual([1, 2, 3, 4]);
  });

  it('stores the reasoning (clipped, labelled) and write_file content only once', async () => {
    const f = fresh();
    const content = Array.from({ length: 30 }, (_, i) => `riga-unica-${i}`).join('\n');
    const reasoning = `INIZIO-RAGIONAMENTO ${'pensiero '.repeat(600)} FINE-RAGIONAMENTO`;
    const head: ChatMessage[] = [
      { role: 'user', content: 'crea il file' },
      { role: 'assistant', content: '', reasoning_content: reasoning, tool_calls: [call('w1', 'write_file', { path: 'a.ts', content })] },
      { role: 'tool', tool_call_id: 'w1', content: 'File scritto.' },
      { role: 'assistant', content: '', tool_calls: [call('w2', 'write_file', { path: 'vuoto.txt', content: '' })] },
      { role: 'tool', tool_call_id: 'w2', content: 'File scritto.' },
    ];
    const r = await archiveCompaction(f.root, head, META);
    const md = f.read(r.path);
    expect(md).toContain('Ragionamento');
    expect(md).toContain('INIZIO-RAGIONAMENTO');
    expect(md).toContain('FINE-RAGIONAMENTO');
    expect(md.length).toBeLessThan(reasoning.length); // clipped, not stored whole
    expect(md.match(/riga-unica-7\b/g)).toHaveLength(1); // content once (in the Diff), not also in the arguments
    expect(md).toContain('+riga-unica-29');
    expect(md).toContain('"path":"a.ts"');
    expect(md).toContain('"path":"vuoto.txt"'); // no diff -> the arguments are kept as they are
  });

  it('replaces the goal text repeated inside an archived prompt with a placeholder, so page 1 of the turn is its real content', async () => {
    const f = fresh();
    const goal = 'Costruisci il motore di calcolo con parser, CLI e test di regressione completi.';
    const head: ChatMessage[] = [
      { role: 'user', content: `Continua verso l'obiettivo.\nObiettivo: ${goal}\nSegui la checklist.` },
      { role: 'assistant', content: 'ok' },
    ];
    const r = await archiveCompaction(f.root, head, { ...META, goal });
    const md = f.read(r.path);
    expect(md).not.toContain(goal);
    expect(md).toContain(`Obiettivo: ${GOAL_PLACEHOLDER}`);
  });

  it('rotates the archive before the readable limit: continues in -2, -3, restarts turn numbers per file and every pointer resolves', async () => {
    const f = fresh();
    const { vault } = await makeVaultService(f.root);
    const big = (n: number): ChatMessage[] => [
      { role: 'user', content: `richiesta ${n}` },
      { role: 'assistant', content: '', tool_calls: [call(`r${n}`, 'run_command', { command: 'dump' })] },
      { role: 'tool', tool_call_id: `r${n}`, content: `USCITA-${n} ${'x'.repeat(40_000)}` },
    ];
    const head = [1, 2, 3, 4, 5].flatMap(big);
    const res = await vault.archiveTurns(head, { ...META, project: 'p', rotateBytes: 100_000 });
    const paths = [...new Set(res.turns.map((t) => t.path))];
    expect(paths).toEqual([
      '_cuckCoDe/Sessions/2026-01-02-p.md',
      '_cuckCoDe/Sessions/2026-01-02-p-2.md',
      '_cuckCoDe/Sessions/2026-01-02-p-3.md',
    ]);
    expect(res.turns.map((t) => t.k)).toEqual([1, 2, 1, 2, 1]);
    for (const p of paths) expect(Buffer.byteLength(f.read(p))).toBeLessThan(140_000);
    for (const [i, t] of res.turns.entries()) {
      const out = await vault.toolRead(t.path, `Turno ${t.k}`);
      expect(out).toContain(`richiesta ${i + 1}`);
    }
    // a second compaction the same day continues in the last part, not in the full ones
    const again = await vault.archiveTurns(big(6), { ...META, project: 'p', compactionNo: 2, rotateBytes: 100_000 });
    expect(again.turns[0].path).toBe('_cuckCoDe/Sessions/2026-01-02-p-3.md');
    vault.dispose();
  });
});

describe('manual notes stay byte-identical across VaultService writes', () => {
  it('saving/proposing/archiving through the service never touches non-_cuckCoDe files', async () => {
    const f = fresh();
    const before = manualSnapshot(f.root);
    const { vault, events } = await makeVaultService(f.root);
    const draft = vault.proposeNote({ category: 'Fixes', title: 'Lezione', content: 'testo', links: ['Contrasto Colori'] }, 'p');
    expect(draft).toBeTruthy();
    const lessons = events.filter((e) => e.type === 'lesson');
    expect(lessons.length).toBeGreaterThan(0);
    const id = (lessons.at(-1) as { lesson: { id: string } }).lesson.id;
    const saved = await vault.saveLesson(id);
    expect(saved?.savedPath?.startsWith('_cuckCoDe/Fixes/')).toBe(true);
    expect(manualSnapshot(f.root)).toEqual(before);
    vault.dispose();
  });
});
