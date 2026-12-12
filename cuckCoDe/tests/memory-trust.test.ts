// Trust labels on persistent memory: legacy migration, injection order/labels, staleness (superseded), source precedence.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeTool } from '../src/main/agent/tools';
import { MemoryService } from '../src/main/services/memory-service';
import type { MemoryFact } from '../src/shared/types';
import { makeTempDir, removeDir } from './helpers/harness';

const dirs: string[] = [];
const tmp = (p: string): string => {
  const d = makeTempDir(p);
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

const MODEL_LABEL = '[da verificare — controlla nel codice prima di usarlo]';

function legacyFact(over: Partial<MemoryFact> & { id: string; text: string }): MemoryFact {
  return { scope: 'global', projectRoot: null, category: 'fact', sourceChatId: null, createdAt: 1, updatedAt: 1, ...over };
}

describe('memory trust labels', () => {
  it('migrates legacy facts without a source conservatively (fix+errorKey/Goal completato -> verified, pinned -> user, else model)', () => {
    const dir = tmp('cuck-trust-');
    const file = path.join(dir, 'memory.json');
    const facts: MemoryFact[] = [
      legacyFact({ id: 'a', text: 'Errore X → Fix verificato: Y', category: 'fix', errorKey: 'k1' }),
      legacyFact({ id: 'b', text: 'Rispondi in italiano', category: 'preference', pinned: true }),
      legacyFact({ id: 'c', text: 'Goal completato: refactor auth. File: a.ts.', category: 'decision' }),
      legacyFact({ id: 'd', text: 'Il progetto usa pnpm', category: 'fact' }),
      legacyFact({ id: 'e', text: 'Fix senza chiave', category: 'fix' }),
      legacyFact({ id: 'f', text: 'Già etichettato', source: 'user' }),
    ];
    fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: 1, facts, projects: [], chats: [] }));
    const snap = new MemoryService({ filePath: file }).getSnapshot();
    const src = Object.fromEntries(snap.facts.map((f) => [f.id, f.source]));
    expect(src).toEqual({ a: 'verified', b: 'user', c: 'verified', d: 'model', e: 'model', f: 'user' });
  });

  it('labels model facts "da verificare" and orders prompt facts user -> verified -> model', async () => {
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-trust-'), 'memory.json') });
    // The model fact is added first, has the most reinforcement and the heaviest category: without tiering it would come first.
    await mem.addFact({ category: 'preference', text: 'Usa sempre tabulazioni larghe', scope: 'global' });
    await mem.addFact({ category: 'preference', text: 'Usa sempre tabulazioni larghe', scope: 'global' });
    await mem.addFact({ category: 'fact', text: 'Il build gira con pnpm', scope: 'global', source: 'verified' });
    await mem.addFact({ category: 'fact', text: 'Commenti in italiano', scope: 'global', source: 'user' });
    const block = mem.buildPromptBlock(null);
    const iUser = block.indexOf('Commenti in italiano');
    const iVer = block.indexOf('Il build gira con pnpm');
    const iModel = block.indexOf('Usa sempre tabulazioni larghe');
    expect(iUser).toBeGreaterThan(-1);
    expect(iUser).toBeLessThan(iVer);
    expect(iVer).toBeLessThan(iModel);
    expect(block).toContain(`- ${MODEL_LABEL} [preference] Usa sempre tabulazioni larghe`);
    expect(block).not.toContain(`${MODEL_LABEL} [fact]`);
  });

  it('turn recall: model facts are labelled and listed after verified ones', async () => {
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-trust-'), 'memory.json') });
    const fillers = ['alpha tabulazione', 'bravo indentazione', 'charlie virgolette', 'delta parentesi', 'echo maiuscole', 'foxtrot commenti', 'golf import', 'hotel spazi', 'india righe', 'juliet encoding'];
    for (const f of fillers) await mem.addFact({ category: 'preference', text: `Regola ${f} nei sorgenti del progetto`, scope: 'global', source: 'user' });
    await mem.addFact({ category: 'fact', text: 'zebrafish comportamento del modello salvato', scope: 'global', source: 'model' });
    await mem.addFact({ category: 'fact', text: 'zebrafish comportamento confermato dal test', scope: 'global', source: 'verified' });
    const recall = mem.buildTurnRecall('zebrafish', null);
    expect(recall).toContain('<memory_recall>');
    expect(recall.indexOf('confermato dal test')).toBeGreaterThan(-1);
    expect(recall.indexOf('confermato dal test')).toBeLessThan(recall.indexOf('salvato'));
    expect(recall).toContain(`- ${MODEL_LABEL} [fact] zebrafish comportamento del modello salvato`);
    expect(recall).not.toContain(`${MODEL_LABEL} [fact] zebrafish comportamento confermato`);
  });

  it('a project fact whose files are ALL gone is superseded (persisted) and never injected; other facts stay', async () => {
    const dir = tmp('cuck-trust-');
    const proj = tmp('cuck-trust-proj-');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'alive.ts'), 'x');
    const file = path.join(dir, 'memory.json');
    const mem = new MemoryService({ filePath: file });
    const add = (text: string, files: string[]) => mem.addFact({ category: 'architecture', text, scope: 'project', projectRoot: proj, files, source: 'user' });
    const gone = await add('Logica di login in vecchio-modulo', ['src/gone.ts', 'src/gone2.ts']);
    const partial = await add('Logica di sessione in due file', ['src/gone.ts', 'src/alive.ts']);
    const noFiles = await add('Stile generale del progetto senza file', []);
    const block = mem.buildPromptBlock(proj);
    expect(block).not.toContain('vecchio-modulo');
    expect(block).toContain('Logica di sessione in due file');
    expect(block).toContain('Stile generale del progetto');
    const snap = mem.getSnapshot();
    expect(snap.facts.find((f) => f.id === gone.id)?.superseded).toMatchObject({ reason: 'missing-files' });
    expect(snap.facts.find((f) => f.id === partial.id)?.superseded).toBeUndefined();
    expect(snap.facts.find((f) => f.id === noFiles.id)?.superseded).toBeUndefined();
    await mem.flush();
    expect(new MemoryService({ filePath: file }).getSnapshot().facts.find((f) => f.id === gone.id)?.superseded?.reason).toBe('missing-files');
    // turn recall never surfaces it either
    expect(mem.buildTurnRecall('vecchio-modulo login', proj)).not.toContain('vecchio-modulo');
  });

  it('does not supersede anything when the project root itself is missing (unmounted drive proves nothing)', async () => {
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-trust-'), 'memory.json') });
    const ghostRoot = path.join(tmp('cuck-trust-'), 'not-there');
    const f = await mem.addFact({ category: 'fact', text: 'Fatto su disco assente', scope: 'project', projectRoot: ghostRoot, files: ['a.ts'], source: 'user' });
    mem.buildPromptBlock(ghostRoot);
    expect(mem.getSnapshot().facts.find((x) => x.id === f.id)?.superseded).toBeUndefined();
  });

  it('the model tool memory_save stores facts labelled "model" even when it asks for pinned', async () => {
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-trust-'), 'memory.json') });
    const res = await executeTool(
      'memory_save',
      { text: 'Il modello ricorda questa cosa', category: 'fact', scope: 'global', pinned: true },
      { root: '', mode: 'code', settings: {} as never, signal: new AbortController().signal, git: {} as never, setTodos: () => undefined, memory: mem },
    );
    expect(res.ok).toBe(true);
    const saved = mem.getSnapshot().facts.find((f) => f.text === 'Il modello ricorda questa cosa');
    expect(saved?.source).toBe('model');
    expect(mem.buildPromptBlock(null)).toContain(`${MODEL_LABEL} [fact] Il modello ricorda questa cosa`);
  });

  it('dedup: the stronger source wins, and a weaker one never rewrites a stronger fact', async () => {
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-trust-'), 'memory.json') });
    const m = await mem.addFact({ category: 'convention', text: 'Usa il punto e virgola nei sorgenti', scope: 'global', source: 'model' });
    expect(m.source).toBe('model');
    const up = await mem.addFact({ category: 'convention', text: 'usa il punto e virgola nei sorgenti', scope: 'global', source: 'user' });
    expect(up.id).toBe(m.id);
    expect(up.source).toBe('user');

    const u = await mem.addFact({ category: 'convention', text: 'Esegui sempre il lint completo prima del commit finale', scope: 'global', source: 'user', pinned: true });
    const weak = await mem.addFact({ category: 'convention', text: 'Esegui sempre il lint completo prima del commit finale ovunque', scope: 'global', source: 'model', pinned: false });
    expect(weak.id).toBe(u.id);
    expect(weak.source).toBe('user');
    expect(weak.text).toBe('Esegui sempre il lint completo prima del commit finale');
    expect(weak.pinned).toBe(true);
    // default (no source) is the untrusted label
    expect((await mem.addFact({ text: 'Una cosa qualunque', scope: 'global' })).source).toBe('model');
    // verified fixes are labelled verified
    const fix = await mem.recordVerifiedFix({ errorKey: 'k', errorSignature: 'ts2322', rootCause: 'tipo', verifiedFix: 'cast', command: 'tsc', files: [], projectRoot: null });
    expect(fix.source).toBe('verified');
  });
});
