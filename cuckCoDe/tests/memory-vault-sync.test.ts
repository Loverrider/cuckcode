// Linked memory notes under <vault>/_cuckCoDe/: render (path-form links, block ids, determinism), write-only-on-change and read-back from Obsidian.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryService } from '../src/main/services/memory-service';
import { MemoryVaultSync } from '../src/main/services/memory-vault-sync';
import { VaultIndex } from '../src/main/vault/indexer';
import { assignBlockIds, assignHubNames, parseEditable, renderPreferences } from '../src/main/vault/memory-notes';
import type { MemoryFact } from '../src/shared/types';
import { makeTempDir, removeDir, waitFor } from './helpers/harness';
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

const PREFS = '_cuckCoDe/Preferenze.md';
const MOC = '_cuckCoDe/00 - cuckCoDe.md';

interface Env {
  fx: FixtureVault;
  mem: MemoryService;
  sync: MemoryVaultSync;
  proj: string;
  hub: string;
  hubRel: string;
  memFile: string;
  run(): Promise<void>;
  read(rel: string): string;
  write(rel: string, content: string): void;
  mtime(rel: string): number;
  facts(): MemoryFact[];
}

async function setup(extraVault: Record<string, string> = {}, opts: { proj?: string } = {}): Promise<Env> {
  const fx = createFixtureVault(extraVault);
  fixtures.push(fx);
  const memFile = path.join(tmp('cuck-sync-mem'), 'memory.json');
  const proj = opts.proj ?? tmp('cuck-sync-proj');
  const mem = new MemoryService({ filePath: memFile, getKnownProjects: () => [proj] });
  await mem.syncFromDisk();
  let index: VaultIndex = await VaultIndex.build(fx.root);
  const sync = new MemoryVaultSync(mem, () => ({ root: fx.root, writable: true, index }), { debounceMs: 10 });
  const hub = mem.projectHubName(proj)!;
  return {
    fx,
    mem,
    sync,
    proj,
    hub,
    hubRel: `_cuckCoDe/Projects/${hub}.md`,
    memFile,
    run: async () => {
      index = await VaultIndex.build(fx.root);
      await sync.flush();
    },
    read: (rel) => fx.read(rel),
    write: (rel, content) => void fx.write(rel, content),
    mtime: (rel) => fs.statSync(path.join(fx.root, ...rel.split('/'))).mtimeMs,
    facts: () => mem.getSnapshot().facts,
  };
}

const lineOf = (text: string, needle: string): string => {
  const l = text.split('\n').find((x) => x.includes(needle));
  if (!l) throw new Error(`line with "${needle}" not found`);
  return l;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('render', () => {
  it('Preferenze: three trust groups, block ids derived from the uuid, deterministic', async () => {
    const e = await setup();
    const u = await e.mem.addFact({ category: 'preference', text: 'Rispondi in italiano', scope: 'global', source: 'user' });
    const v = await e.mem.addFact({ category: 'fix', text: 'Errore A → Fix verificato: B', scope: 'global', source: 'verified' });
    const m = await e.mem.addFact({ category: 'fact', text: 'Il modello pensa che serva pnpm', scope: 'global', source: 'model' });
    await e.run();
    const text = e.read(PREFS);
    expect(text).toMatch(/^---\ntipo: memoria\ntags: \[cuckcode\]\naggiornato: \d{4}-\d{2}-\d{2}\n---\n# Preferenze\n/);
    expect(text).toContain('> Puoi modificare, cancellare o aggiungere righe `- testo`');
    const iU = text.indexOf('## Dette da te');
    const iV = text.indexOf('## Verificate');
    const iM = text.indexOf('## Da verificare (salvate dal modello)');
    expect(iU).toBeGreaterThan(0);
    expect(iU).toBeLessThan(iV);
    expect(iV).toBeLessThan(iM);
    const id8 = (f: MemoryFact) => f.id.replace(/-/g, '').slice(0, 8);
    expect(lineOf(text, 'Rispondi in italiano')).toBe(`- **[preference]** Rispondi in italiano ^m-${id8(u)}`);
    expect(text.indexOf('Rispondi in italiano')).toBeGreaterThan(iU);
    expect(text.indexOf('Rispondi in italiano')).toBeLessThan(iV);
    expect(lineOf(text, 'Fix verificato')).toBe(`- **[fix]** Errore A → Fix verificato: B ^m-${id8(v)}`);
    expect(text.indexOf('Fix verificato')).toBeGreaterThan(iV);
    expect(text.indexOf('Fix verificato')).toBeLessThan(iM);
    expect(lineOf(text, 'pensa che serva pnpm')).toBe(`- **[fact]** Il modello pensa che serva pnpm ^m-${id8(m)}`);
    expect(text.indexOf('pensa che serva pnpm')).toBeGreaterThan(iM);

    // pure render is deterministic
    const facts = e.facts().filter((f) => f.scope === 'global');
    expect(renderPreferences(facts, '2026-01-01')).toBe(renderPreferences([...facts].reverse(), '2026-01-01'));
  });

  it('block ids stay unique inside a file even when two uuids share the first 8 hex digits', () => {
    const mk = (id: string): MemoryFact => ({ id, scope: 'global', projectRoot: null, category: 'fact', text: id, sourceChatId: null, createdAt: 1, updatedAt: 1 });
    const ids = assignBlockIds([mk('aaaaaaaa-0000-4000-8000-000000000001'), mk('aaaaaaaa-0000-4000-8000-000000000002'), mk('bbbbbbbb-0000-4000-8000-000000000003')]);
    expect(new Set(ids.values()).size).toBe(3);
    for (const v of ids.values()) expect(v).toMatch(/^m-[0-9a-f]{8}$/);
    // order independent
    const back = assignBlockIds([mk('bbbbbbbb-0000-4000-8000-000000000003'), mk('aaaaaaaa-0000-4000-8000-000000000002'), mk('aaaaaaaa-0000-4000-8000-000000000001')]);
    expect([...back.entries()].sort()).toEqual([...ids.entries()].sort());
  });

  it('hub + MOC: frontmatter, path-form links only, generated sections, the map note only when it exists in the index', async () => {
    const e = await setup({
      '_cuckCoDe/Decisions/2026-02-01-decisione-app.md': `---\ntype: decision\nproject: "APPNAME"\n---\n# Decisione app\n`,
      '_cuckCoDe/Fixes/2026-02-02-fix-app.md': `---\ntype: fix\nprogetto: "[[_cuckCoDe/Projects/APPHUB|App]]"\n---\n# Fix app\n`,
      '_cuckCoDe/Fixes/2026-02-03-fix-altro.md': `---\ntype: fix\nproject: "Altro progetto"\n---\n# Fix altro\n`,
      '_cuckCoDe/Sessions/2026-02-04-SLUG.md': `# Sessione\n`,
    });
    // rename placeholders to the real project name / hub name
    const name = path.basename(e.proj);
    for (const [rel, c] of Object.entries({
      '_cuckCoDe/Decisions/2026-02-01-decisione-app.md': e.read('_cuckCoDe/Decisions/2026-02-01-decisione-app.md').replace('APPNAME', name),
      '_cuckCoDe/Fixes/2026-02-02-fix-app.md': e.read('_cuckCoDe/Fixes/2026-02-02-fix-app.md').replace('APPHUB', e.hub).replace('|App]]', `|${name}]]`),
    })) e.write(rel, c);
    fs.renameSync(path.join(e.fx.root, '_cuckCoDe/Sessions/2026-02-04-SLUG.md'), path.join(e.fx.root, `_cuckCoDe/Sessions/2026-02-04-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/g, '')}.md`));
    await e.mem.addFact({ category: 'decision', text: 'Usa SQLite', scope: 'project', projectRoot: e.proj, source: 'user' });
    e.mem.recordVaultNoteUse(e.proj, ['Web Excellence/00 - MOC Web.md', 'Web Excellence/Contrasto Colori.md', '_cuckCoDe/Fixes/x.md']);
    await e.run();

    const hub = e.read(e.hubRel);
    expect(hub).toMatch(new RegExp(`^---\\ntipo: progetto\\npercorso: ${JSON.stringify(e.proj).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\nstack: \\[.*\\]\\ntags: \\[cuckcode, progetto/[a-z0-9-]+\\]\\naggiornato: \\d{4}-\\d{2}-\\d{2}\\n---\\n# ${name}\\n`));
    expect(hub).toContain('## Memoria del progetto');
    expect(hub).toContain('### Dette da te');
    expect(lineOf(hub, 'Usa SQLite')).toMatch(/^- \*\*\[decision\]\*\* Usa SQLite \^m-[0-9a-f]{8}$/);
    expect(hub).toContain('## Decisioni\n\n- [[_cuckCoDe/Decisions/2026-02-01-decisione-app|Decisione app]]');
    expect(hub).toContain('## Fix\n\n- [[_cuckCoDe/Fixes/2026-02-02-fix-app|Fix app]]');
    expect(hub).not.toContain('fix-altro');
    expect(hub).toMatch(/## Sessioni\n\n- \[\[_cuckCoDe\/Sessions\/2026-02-04-/);
    expect(hub).toContain('- [[Web Excellence/Contrasto Colori|Contrasto Colori]]');
    expect(hub).not.toContain('_cuckCoDe/Fixes/x');
    // every wikilink in every managed note is in path form (contains a folder), never a bare title
    const all = [hub, e.read(PREFS), e.read(MOC)].join('\n');
    const links = [...all.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect(l).toMatch(/^[^|]+\/[^|]+\|[^|]+$/);

    const moc = e.read(MOC);
    expect(moc).toMatch(/^---\ntipo: moc\ntags: \[cuckcode\]\naggiornato: \d{4}-\d{2}-\d{2}\n---\n/);
    expect(moc).toContain('- [[_cuckCoDe/Preferenze|Preferenze]]');
    expect(moc).toContain(`- [[_cuckCoDe/Projects/${e.hub}|${name}]]`);
    expect(moc).toContain('- [[_cuckCoDe/Decisions/2026-02-01-decisione-app|Decisione app]]');
    expect(moc).toContain('- [[Web Excellence/00 - MOC Web|MOC Web Excellence]]'); // area MOC used by the project
    expect(moc).not.toContain('Mappa Globale del Vault'); // not in this vault

    const e2 = await setup({ '00 - Mappa Globale del Vault.md': '# 00 - Mappa Globale del Vault\nAtlante.\n' });
    await e2.run();
    expect(e2.read(MOC)).toContain('- [[00 - Mappa Globale del Vault|00 - Mappa Globale del Vault]]');
  });

  it('the MOC lists only the 10 most recent decisions', async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 12; i++) files[`_cuckCoDe/Decisions/2026-03-${String(i).padStart(2, '0')}-d${i}.md`] = `# D${i}\n`;
    const e = await setup(files);
    await e.run();
    const moc = e.read(MOC);
    expect((moc.match(/\[\[_cuckCoDe\/Decisions\//g) ?? []).length).toBe(10);
    expect(moc).toContain('2026-03-12-d12');
    expect(moc).not.toContain('2026-03-01-d1|');
    expect(moc).not.toContain('2026-03-02-d2|');
  });

  it('two projects with the same folder name get distinct hubs <Nome> (<4 hex>)', async () => {
    const a = path.join(tmp('cuck-sync-a'), 'app');
    const b = path.join(tmp('cuck-sync-b'), 'app');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const names = assignHubNames([{ root: a, name: 'app' }, { root: b, name: 'app' }, { root: '/x/other', name: 'other' }]);
    expect(names.get(a)).toMatch(/^app \([0-9a-f]{4}\)$/);
    expect(names.get(b)).toMatch(/^app \([0-9a-f]{4}\)$/);
    expect(names.get(a)).not.toBe(names.get(b));
    expect(names.get('/x/other')).toBe('other');

    const fx = createFixtureVault();
    fixtures.push(fx);
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-sync-mem'), 'memory.json'), getKnownProjects: () => [a, b] });
    await mem.syncFromDisk();
    const sync = new MemoryVaultSync(mem, () => ({ root: fx.root, writable: true, index: null }));
    await sync.flush();
    const files = fs.readdirSync(path.join(fx.root, '_cuckCoDe', 'Projects')).sort();
    expect(files).toHaveLength(2);
    expect(files.every((n) => /^app \([0-9a-f]{4}\)\.md$/.test(n))).toBe(true);
  });
});

describe('write only when changed, user notes untouched', () => {
  it('a second pass (even on another day) rewrites nothing; a new fact rewrites only Preferenze', async () => {
    const e = await setup();
    await e.mem.addFact({ category: 'preference', text: 'Una preferenza', scope: 'global', source: 'user' });
    await e.run();
    const rels = [PREFS, MOC, e.hubRel];
    const before = rels.map((r) => e.mtime(r));
    const prefsBefore = e.read(PREFS);
    await sleep(30);
    const nextDay = new MemoryVaultSync(e.mem, () => ({ root: e.fx.root, writable: true, index: null }), { now: () => new Date(Date.now() + 3 * 86_400_000) });
    await nextDay.flush();
    await e.run();
    expect(rels.map((r) => e.mtime(r))).toEqual(before);
    expect(e.read(PREFS)).toBe(prefsBefore);

    await e.mem.addFact({ category: 'fact', text: 'Un altro fatto globale', scope: 'global', source: 'user' });
    await sleep(30);
    await e.run();
    expect(e.mtime(PREFS)).toBeGreaterThan(before[0]);
    expect(e.mtime(MOC)).toBe(before[1]);
    expect(e.mtime(e.hubRel)).toBe(before[2]);
    expect(e.read(PREFS)).toContain('Un altro fatto globale');
  });

  it('user notes stay byte-identical after a full sync; the old Memory.md mirror is removed only when it is the mirror', async () => {
    const e = await setup({ '_cuckCoDe/Memory.md': '---\ntype: memory\ntitle: "Memoria Persistente cuckCoDe"\n---\n# Memoria Persistente cuckCoDe\n' });
    const before = manualSnapshot(e.fx.root);
    await e.mem.addFact({ category: 'preference', text: 'Prova', scope: 'global', source: 'user' });
    await e.mem.addFact({ category: 'fact', text: 'Fatto di progetto', scope: 'project', projectRoot: e.proj, source: 'model' });
    e.mem.recordVaultNoteUse(e.proj, ['Web Excellence/Contrasto Colori.md']);
    await e.run();
    await e.run();
    expect(manualSnapshot(e.fx.root)).toEqual(before);
    expect(e.fx.exists('_cuckCoDe/Memory.md')).toBe(false);
    expect(e.mem.getSnapshot().vaultMirrorPath).toBe(MOC);

    const g = await setup({ '_cuckCoDe/Memory.md': '# Mia nota\nnon toccare\n' });
    await g.run();
    expect(g.fx.exists('_cuckCoDe/Memory.md')).toBe(true);
  });

  it('nothing is written (and no mirror path) when the vault is not writable; the debounced schedule() does run later', async () => {
    const fx = createFixtureVault();
    fixtures.push(fx);
    const mem = new MemoryService({ filePath: path.join(tmp('cuck-sync-mem'), 'memory.json') });
    await mem.addFact({ category: 'preference', text: 'x', scope: 'global', source: 'user' });
    const ro = new MemoryVaultSync(mem, () => ({ root: fx.root, writable: false, index: null }));
    await ro.flush();
    expect(fx.exists(PREFS)).toBe(false);
    expect(mem.getSnapshot().vaultMirrorPath).toBeNull();

    const rw = new MemoryVaultSync(mem, () => ({ root: fx.root, writable: true, index: null }), { debounceMs: 20 });
    rw.schedule();
    rw.schedule();
    expect(fx.exists(PREFS)).toBe(false);
    await waitFor(() => fx.exists(PREFS));
    await rw.flush();
    expect(fx.read(PREFS)).toContain('^m-');
  });
});

describe('read-back from Obsidian', () => {
  async function seeded() {
    const e = await setup();
    const keep = await e.mem.addFact({ category: 'preference', text: 'Tieni questa regola', scope: 'global', source: 'user' });
    const drop = await e.mem.addFact({ category: 'preference', text: 'Cancella questa regola', scope: 'global', source: 'user' });
    const edit = await e.mem.addFact({ category: 'convention', text: 'Testo originale della convenzione', scope: 'global', source: 'verified' });
    const model = await e.mem.addFact({ category: 'fact', text: 'Cosa detta dal modello', scope: 'global', source: 'model' });
    const pfact = await e.mem.addFact({ category: 'fact', text: 'Fatto di progetto del modello', scope: 'project', projectRoot: e.proj, source: 'model' });
    await e.run();
    return { e, keep, drop, edit, model, pfact };
  }
  const find = (e: Env, id: string) => e.facts().find((f) => f.id === id);

  it('deleting a line deletes the fact; editing the text updates it (source user); adding a bullet adds a user fact', async () => {
    const { e, keep, drop, edit } = await seeded();
    let text = e.read(PREFS);
    text = text.split('\n').filter((l) => !l.includes('Cancella questa regola')).join('\n');
    text = text.replace('Testo originale della convenzione', 'Testo corretto da me');
    text = text.replace('## Verificate', '- Nuova regola scritta in Obsidian\n- **[decision]** Decisione con categoria\n* non è un bullet valido\ntesto libero\n1. elenco numerato\n\n## Verificate');
    e.write(PREFS, text);
    await e.run();

    expect(find(e, drop.id)).toBeUndefined();
    expect(find(e, keep.id)?.text).toBe('Tieni questa regola');
    const edited = find(e, edit.id)!;
    expect(edited.text).toBe('Testo corretto da me');
    expect(edited.source).toBe('user');
    expect(edited.category).toBe('convention');
    const added = e.facts().find((f) => f.text === 'Nuova regola scritta in Obsidian')!;
    expect(added).toMatchObject({ source: 'user', category: 'preference', scope: 'global' });
    expect(e.facts().find((f) => f.text === 'Decisione con categoria')).toMatchObject({ source: 'user', category: 'decision' });
    expect(e.facts().some((f) => /bullet valido|testo libero|elenco numerato/.test(f.text))).toBe(false);
    // the file was regenerated with ids on the new lines and no trace of the deleted one
    const after = e.read(PREFS);
    expect(after).not.toContain('Cancella questa regola');
    expect(lineOf(after, 'Nuova regola scritta in Obsidian')).toMatch(/^- \*\*\[preference\]\*\* Nuova regola scritta in Obsidian \^m-[0-9a-f]{8}$/);
    expect(after.indexOf('Nuova regola scritta in Obsidian')).toBeLessThan(after.indexOf('## Verificate'));
  });

  it('a model line moved into "Dette da te" or "Verificate" becomes a user fact; staying put keeps it model', async () => {
    const { e, model, pfact } = await seeded();
    const modelLine = lineOf(e.read(PREFS), 'Cosa detta dal modello');
    let text = e.read(PREFS).split('\n').filter((l) => l !== modelLine).join('\n');
    text = text.replace('## Dette da te\n', `## Dette da te\n\n${modelLine}\n`);
    e.write(PREFS, text);
    const pf = lineOf(e.read(e.hubRel), 'Fatto di progetto del modello');
    let hub = e.read(e.hubRel).split('\n').filter((l) => l !== pf).join('\n');
    hub = hub.replace('### Verificate\n', `### Verificate\n\n${pf}\n`);
    e.write(e.hubRel, hub);
    await e.run();
    expect(find(e, model.id)).toMatchObject({ source: 'user', text: 'Cosa detta dal modello' });
    expect(find(e, pfact.id)).toMatchObject({ source: 'user', scope: 'project' });
    expect(e.read(PREFS).indexOf('Cosa detta dal modello')).toBeLessThan(e.read(PREFS).indexOf('## Verificate'));

    // an edit that leaves the line in the model group keeps nothing "verified" about it, a plain re-run changes nothing
    const again = await seeded();
    await again.e.run();
    expect(find(again.e, again.model.id)?.source).toBe('model');
  });

  it('hub: edits to "## Memoria del progetto" are read back (new bullet = project fact, default category fact); generated sections are not parsed', async () => {
    const { e } = await seeded();
    let hub = e.read(e.hubRel);
    hub = hub.replace('### Dette da te\n', '### Dette da te\n\n- Regola scritta nell’hub\n- **[architecture]** Architettura a livelli\n');
    hub += '\n## Appunti miei\n\n- questo non è memoria\n';
    e.write(e.hubRel, hub);
    await e.run();
    expect(e.facts().find((f) => f.text === 'Regola scritta nell’hub')).toMatchObject({ scope: 'project', source: 'user', category: 'fact' });
    expect(e.facts().find((f) => f.text === 'Architettura a livelli')).toMatchObject({ scope: 'project', category: 'architecture' });
    expect(e.facts().some((f) => f.text.includes('questo non è memoria'))).toBe(false);
  });

  it('an unknown block id in the model group stays "model"; elsewhere it is a user fact', () => {
    const r = parseEditable(
      '# Preferenze\n\n## Dette da te\n- da utente ^m-deadbeef\n\n## Verificate\n\n## Da verificare (salvate dal modello)\n- dal modello ^m-0badf00d\n',
      'prefs',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lines.map((l) => [l.text, l.blockId, l.group])).toEqual([['da utente', 'm-deadbeef', 'user'], ['dal modello', 'm-0badf00d', 'model']]);
  });

  it('a truncated / empty / heading-less file never deletes anything and is not overwritten; the next good version is read normally', async () => {
    const { e, keep, drop, edit, model } = await seeded();
    const good = e.read(PREFS);
    const cases = ['', '   \n', good.slice(0, good.indexOf('## Verificate')), good.replace('## Dette da te', '## Altro titolo'), '---\ntipo: memoria\n---\n# Preferenze\n'];
    for (const bad of cases) {
      e.write(PREFS, bad);
      await e.mem.addFact({ category: 'fact', text: `forza una scrittura ${Math.random()}`, scope: 'global', source: 'user' });
      await e.run();
      for (const id of [keep.id, drop.id, edit.id, model.id]) expect(find(e, id)).toBeDefined();
      expect(e.read(PREFS)).toBe(bad);
    }
    // hub: same protection
    const hubGood = e.read(e.hubRel);
    e.write(e.hubRel, hubGood.replace('## Memoria del progetto', '## Altra cosa'));
    await e.run();
    expect(e.facts().filter((f) => f.scope === 'project')).toHaveLength(1);
    expect(e.read(e.hubRel)).toContain('## Altra cosa');

    // the complete file comes back (e.g. sync finished): edits are applied and the file regenerates
    e.write(PREFS, good.split('\n').filter((l) => !l.includes('Cancella questa regola')).join('\n'));
    e.write(e.hubRel, hubGood);
    await e.run();
    expect(find(e, drop.id)).toBeUndefined();
    expect(find(e, keep.id)).toBeDefined();
    expect(e.read(PREFS)).toContain('forza una scrittura');
  });

  it('a user edit made between two app writes is ingested BEFORE the next rewrite (never lost)', async () => {
    const { e, drop, keep } = await seeded();
    // the user edits in Obsidian...
    e.write(PREFS, e.read(PREFS).split('\n').filter((l) => !l.includes('Cancella questa regola')).join('\n').replace('## Verificate', '- Aggiunta fatta mentre l’app era occupata\n\n## Verificate'));
    // ...and, before the app noticed, the app changes memory (which triggers a rewrite)
    await e.mem.addFact({ category: 'fact', text: 'Fatto nuovo del modello', scope: 'global', source: 'model' });
    await e.run();
    const text = e.read(PREFS);
    expect(find(e, drop.id)).toBeUndefined();
    expect(text).not.toContain('Cancella questa regola');
    expect(text).toContain('Aggiunta fatta mentre l’app era occupata');
    expect(text).toContain('Fatto nuovo del modello');
    expect(find(e, keep.id)).toBeDefined();
  });

  it('edits made while the app was closed are ingested at startup (hashes are persisted in memory.json)', async () => {
    const { e, drop } = await seeded();
    e.sync.dispose();
    await e.mem.flush();
    e.write(PREFS, e.read(PREFS).split('\n').filter((l) => !l.includes('Cancella questa regola')).join('\n'));
    const mem2 = new MemoryService({ filePath: e.memFile, getKnownProjects: () => [e.proj] });
    expect(Object.keys(mem2.getVaultNoteRecords())).toContain(PREFS);
    const sync2 = new MemoryVaultSync(mem2, () => ({ root: e.fx.root, writable: true, index: null }));
    await sync2.flush();
    expect(mem2.getSnapshot().facts.find((f) => f.id === drop.id)).toBeUndefined();
    expect(e.read(PREFS)).not.toContain('Cancella questa regola');
  });

  it('facts superseded as stale are not shown and are never deleted by a read-back', async () => {
    const { e } = await seeded();
    const stale = await e.mem.addFact({ category: 'architecture', text: 'Fatto stantio', scope: 'project', projectRoot: e.proj, files: ['non/esiste.ts'], source: 'user' });
    e.mem.buildTurnRecall('qualcosa di interessante', e.proj);
    expect(find(e, stale.id)?.superseded?.reason).toBe('missing-files');
    await e.run();
    expect(e.read(e.hubRel)).not.toContain('Fatto stantio');
    e.write(e.hubRel, e.read(e.hubRel).replace('### Dette da te\n', '### Dette da te\n\n- Un’altra riga\n'));
    await e.run();
    expect(find(e, stale.id)).toBeDefined();
  });
});
