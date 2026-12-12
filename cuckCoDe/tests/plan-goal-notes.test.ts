// /plan and /goal results as linked notes in the vault (_cuckCoDe/Plans, _cuckCoDe/Goals), /approve of the saved version and the path check.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { contentHash } from '../src/main/vault/memory-notes';
import { parseFrontmatter } from '../src/main/vault/markdown';
import { buildProposalDraft, dateStamp } from '../src/main/vault/writeback';
import { extractPlanSection } from '../src/main/vault/work-notes';
import type { SystemMessage } from '../src/shared/types';
import { createHarness, startMockLlama, waitFor, type Harness, type MockLlama } from './helpers/harness';
import { createFixtureVault, manualSnapshot, type FixtureVault } from './helpers/vault-fixture';

let mock: MockLlama;
const harnesses: Harness[] = [];
const fixtures: FixtureVault[] = [];

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
});
afterAll(async () => {
  await mock.close();
});
afterEach(() => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  while (fixtures.length) fixtures.pop()?.cleanup();
  mock.requests.length = 0;
  vi.restoreAllMocks();
});

async function setupVault(overrides: Parameters<typeof createHarness>[1] = {}) {
  const fx = createFixtureVault();
  fixtures.push(fx);
  const h = createHarness(mock, overrides, { vaultRoot: fx.root });
  harnesses.push(h);
  await h.vault!.select();
  return { h, fx };
}

const TODAY = () => dateStamp(new Date());
const systemTexts = (h: Harness): SystemMessage[] => h.messages().filter((m): m is SystemMessage => m.kind === 'system');
const sysPrompt = (r: MockLlama['requests'][number]): string => String(r.messages[0].content);
const lastUser = (r: MockLlama['requests'][number]): string => String(r.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');
const PLAN_REQUEST = 'migliora il contrasto dei colori dei pulsanti';

/** Plan turn + the vault path of its note. */
async function plan(h: Harness, request = PLAN_REQUEST): Promise<string> {
  await h.runner.submit(`/plan ${request}`);
  const rel = h.runner.getState().planNotePath;
  expect(rel).toBeTruthy();
  return rel!;
}

describe('/plan -> note in _cuckCoDe/Plans', () => {
  it('writes the plan with the frontmatter, hint and sections of the contract; the user notes stay byte-identical', async () => {
    const { h, fx } = await setupVault();
    const before = manualSnapshot(fx.root);
    const rel = await plan(h);
    expect(rel).toBe(`_cuckCoDe/Plans/${TODAY()}-migliora-il-contrasto-dei-colori-dei-pulsanti.md`);
    const md = fx.read(rel);
    const { data, body } = parseFrontmatter(md);
    expect(data).toMatchObject({ tipo: 'piano', stato: 'bozza', fonte: 'modello', chat: h.runner.getState().chatId });
    expect(data.progetto).toBe('[[_cuckCoDe/Projects/ws|ws]]');
    expect(data.tags).toEqual(['cuckcode', 'cuckcode/piano', 'progetto/ws']);
    expect(Number.isNaN(Date.parse(String(data.creato)))).toBe(false);
    expect(body).toContain('# Piano — migliora il contrasto dei colori dei pulsanti');
    expect(body).toMatch(/^> .*Obsidian.*\/approve/m);
    const state = h.runner.getState();
    expect(extractPlanSection(md)).toBe(state.lastPlan!.trim());
    expect(md).toMatch(/## Note del vault usate\n\n- \[\[Web Excellence\/Contrasto Colori\|Contrasto Colori\]\]/);
    expect(md).toMatch(/## Esito\n\n_in attesa_\n$/);
    expect(state.planNoteHash).toBe(contentHash(md));
    expect(state.planReady).toBe(true);
    // a chat message points to the note (the UI offers "Apri in Obsidian" on it)
    expect(systemTexts(h).some((m) => m.notePath === rel)).toBe(true);
    expect(manualSnapshot(fx.root)).toEqual(before);
  });

  it('never overwrites: the same plan request twice gets -2', async () => {
    const { h, fx } = await setupVault();
    const first = await plan(h);
    const second = await plan(h);
    expect(second).toBe(first.replace(/\.md$/, '-2.md'));
    expect(fx.exists(first)).toBe(true);
    expect(fx.exists(second)).toBe(true);
  });

  it('is persisted with the chat (back-compatible) and writes nothing without a writable vault', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    const saved = await h.chats.load(h.root, h.runner.getState().chatId!);
    expect(saved).toMatchObject({ planNotePath: rel, planNoteHash: h.runner.getState().planNoteHash });

    const ro = await setupVault();
    vi.spyOn(ro.h.vault!, 'isWritable').mockReturnValue(false);
    await ro.h.runner.submit(`/plan ${PLAN_REQUEST}`);
    expect(ro.h.runner.getState()).toMatchObject({ planReady: true, planNotePath: null });
    expect(ro.fx.exists('_cuckCoDe/Plans')).toBe(false);

    const none = createHarness(mock);
    harnesses.push(none);
    await none.runner.submit(`/plan ${PLAN_REQUEST}`);
    expect(none.runner.getState()).toMatchObject({ planReady: true, planNotePath: null });
    expect(fx.exists(rel)).toBe(true);
  });
});

describe('/approve executes the version saved in the vault', () => {
  it('unchanged note: runs the in-memory plan, stato approvato -> eseguito, Esito filled', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    const original = fx.read(rel);
    const written: string[] = [];
    const real = h.vault!.updateManagedNote.bind(h.vault!);
    vi.spyOn(h.vault!, 'updateManagedNote').mockImplementation(async (r, c) => {
      written.push(c);
      return real(r, c);
    });
    const lastPlan = h.runner.getState().lastPlan!;
    const firstApproveRequest = mock.requests.length;
    await h.runner.submit('/approve');
    expect(h.runner.getState().goal?.phase).toBe('done'); // /approve runs the plan as a goal
    expect(sysPrompt(mock.requests[firstApproveRequest])).toContain(lastPlan.slice(0, 40));
    expect(systemTexts(h).some((m) => /Piano modificato in Obsidian/.test(m.text))).toBe(false);
    expect(written[0]).toBe(original.replace('stato: bozza', 'stato: approvato'));
    const finalMd = fx.read(rel);
    expect(parseFrontmatter(finalMd).data.stato).toBe('eseguito');
    expect(finalMd).not.toContain('_in attesa_');
    expect(finalMd).toMatch(/## Esito\n\n- Data: \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n- Stato: eseguito\n- File toccati: `goal.txt`\n- Verifiche riuscite \(exit 0\): nessuno\n$/);
    expect(extractPlanSection(finalMd)).toBe(extractPlanSection(original));
    expect(h.runner.getState().planNoteHash).toBe(contentHash(finalMd));
  });

  it('edited in Obsidian: runs the edited ## Piano, keeps the user body byte-identical, warns about missing files in the request', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    const original = fx.read(rel);
    const edited = original
      .replace(/## Piano\n\n[\s\S]*?\n\n(?=## )/, '## Piano\n\nPasso A: modifica `docs/[[write:docs/out.ts]].md` e src/esiste.ts\nPasso B: verifica\n\n## Mie note\nNon toccare questa sezione.\n\n')
      .replace('stato: bozza', 'stato: bozza\nrevisore: "io"');
    expect(edited).not.toBe(original);
    fs.mkdirSync(path.join(h.root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'src', 'esiste.ts'), '// ok\n');
    fx.write(rel, edited);
    const written: string[] = [];
    const real = h.vault!.updateManagedNote.bind(h.vault!);
    vi.spyOn(h.vault!, 'updateManagedNote').mockImplementation(async (r, c) => {
      written.push(c);
      return real(r, c);
    });

    const firstApproveRequest = mock.requests.length;
    await h.runner.submit('/approve');

    const req = mock.requests[firstApproveRequest];
    expect(sysPrompt(req)).toContain('Passo A');
    expect(sysPrompt(req)).not.toContain('Risposta mock');
    expect(h.runner.getState().goal?.text).toContain('Passo A'); // the goal carries the plan actually approved (the Obsidian edit)
    expect(h.runner.getState().goal?.text).not.toContain('Risposta mock');
    expect(systemTexts(h).some((m) => m.text === 'Piano modificato in Obsidian: eseguo la versione salvata nel vault.' && m.level === 'info')).toBe(true);
    // only the stato line changed on approval; the user's body (extra section, extra frontmatter key) is untouched
    expect(written[0]).toBe(edited.replace('stato: bozza', 'stato: approvato'));
    // the missing file is reported to the model and to the user; the existing one is not
    expect(lastUser(req)).toContain('Attenzione — il piano cita file che NON esistono nel progetto: docs/[[write:docs/out.ts]].md.');
    expect(lastUser(req)).not.toContain('src/esiste.ts.');
    expect(lastUser(req)).toContain('list_files / search');
    expect(systemTexts(h).some((m) => m.level === 'warn' && m.text.startsWith('Attenzione — il piano cita file che NON esistono'))).toBe(true);
    // the mock followed the trigger in the warning: a file was written during the approved run
    expect(h.exists('docs/out.ts')).toBe(true);
    const finalMd = fx.read(rel);
    // the marker-driven mock run never declares the goal complete: the note ends interrotto (the done path is covered above)
    const expected = edited.replace('stato: bozza', 'stato: interrotto');
    expect(finalMd.slice(0, finalMd.indexOf('## Esito'))).toBe(expected.slice(0, expected.indexOf('## Esito')));
    expect(finalMd).toContain('- File toccati: `docs/out.ts`');
  });

  it('Esito lists the verifying commands that exited 0 during the approved run', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    // the mock follows the [[goal-cmd:...]] trigger of the approved goal (run the command, then complete)
    fx.write(rel, fx.read(rel).replace(/## Piano\n\n[\s\S]*?\n\n(?=## )/, '## Piano\n\nVerifica con `docs/[[goal-cmd:hostname]].md`\n\n'));
    await h.runner.submit('/approve');
    expect(h.runner.getState().goal?.phase).toBe('done');
    expect(h.tools().find((t) => t.tool === 'run_command')).toMatchObject({ status: 'done' });
    expect(fx.read(rel)).toMatch(/- Verifiche riuscite \(exit 0\): `hostname`\n/);
  });

  it('missing or empty ## Piano section: warns and keeps the in-memory plan', async () => {
    for (const replacement of ['## Altro\n\n', '## Piano\n\n']) {
      const { h, fx } = await setupVault();
      const rel = await plan(h);
      const lastPlan = h.runner.getState().lastPlan!;
      fx.write(rel, fx.read(rel).replace(/## Piano\n\n[\s\S]*?\n\n(?=## )/, replacement));
      const first = mock.requests.length;
      await h.runner.submit('/approve');
      expect(systemTexts(h).some((m) => m.level === 'warn' && /«## Piano».*vuota o mancante/.test(m.text))).toBe(true);
      expect(sysPrompt(mock.requests[first])).toContain(lastPlan.slice(0, 40));
      expect(parseFrontmatter(fx.read(rel)).data.stato).toBe('eseguito');
      mock.requests.length = 0;
    }
  });

  it('a note renamed or deleted in Obsidian falls back to the in-memory plan', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    fs.rmSync(path.join(fx.root, ...rel.split('/')));
    const first = mock.requests.length;
    await h.runner.submit('/approve');
    expect(sysPrompt(mock.requests[first])).toContain('Piano approvato di riferimento');
    expect(fx.exists(rel)).toBe(false);
  });

  it('stato interrotto when the approved run is stopped', async () => {
    const { h, fx } = await setupVault();
    const rel = await plan(h);
    const run = h.runner.submit('/approve');
    await waitFor(() => h.runner.getState().running);
    h.runner.stop();
    await run;
    const md = fx.read(rel);
    expect(parseFrontmatter(md).data.stato).toBe('interrotto');
    expect(md).toContain('- Stato: interrotto');
    expect(md).not.toContain('_in attesa_');
  });
});

describe('path check without a vault (in-memory plan)', () => {
  it('appends the warning to the approval prompt only when the plan cites files that do not exist', async () => {
    const h = createHarness(mock);
    harnesses.push(h);
    fs.mkdirSync(path.join(h.root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'src', 'real.ts'), '// ok\n');
    await h.runner.submit('/plan Modifica src/real.ts e src/ghost.ts');
    const first = mock.requests.length;
    await h.runner.submit('/approve');
    const req = mock.requests[first];
    expect(lastUser(req)).toMatch(/piano è approvato/);
    expect(lastUser(req)).toContain('Attenzione — il piano cita file che NON esistono nel progetto: src/ghost.ts.');
    expect(lastUser(req)).not.toMatch(/NON esistono nel progetto: [^.]*src\/real\.ts/); // the plan itself (goal contract) still names it
    expect(h.messages().filter((m) => m.kind === 'user').at(-1)).toMatchObject({ text: '/approve' }); // the user sees /approve, not the warning

    const clean = createHarness(mock);
    harnesses.push(clean);
    await clean.runner.submit('/plan Descrivi i passi senza citare file');
    const cleanFirst = mock.requests.length;
    await clean.runner.submit('/approve');
    expect(lastUser(mock.requests[cleanFirst])).not.toContain('Attenzione');
  });
});

describe('/goal -> note in _cuckCoDe/Goals', () => {
  const goalNotes = (fx: FixtureVault): string[] => {
    const dir = path.join(fx.root, '_cuckCoDe', 'Goals');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')) : [];
  };

  it('a done goal gets a verificato note with the report, hub, and the Decision it produced', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    const before = manualSnapshot(fx.root);
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(h.runner.getState().goal?.phase).toBe('done');
    const [file] = goalNotes(fx);
    expect(file).toMatch(/^\d{4}-\d{2}-\d{2}-\d{4}-goal-crea-goal-txt\.md$/);
    const rel = `_cuckCoDe/Goals/${file}`;
    const md = fx.read(rel);
    const { data, body } = parseFrontmatter(md);
    const reportRel = h.runner.getState().goal!.reportPath!;
    expect(data).toMatchObject({ tipo: 'goal', esito: 'done', fonte: 'verificato', report: path.join(h.root, ...reportRel.split('/')) });
    expect(data.progetto).toBe('[[_cuckCoDe/Projects/ws|ws]]');
    expect(data.tags).toEqual(['cuckcode', 'cuckcode/goal', 'progetto/ws']);
    expect(body).toContain(h.read(reportRel).split('\n')[0]); // same markdown as the workspace report
    expect(body).toContain('## Collegamenti');
    const decisions = fs.readdirSync(path.join(fx.root, '_cuckCoDe', 'Decisions'));
    expect(decisions).toHaveLength(1);
    expect(body).toContain(`- Decisione: [[_cuckCoDe/Decisions/${decisions[0].replace(/\.md$/, '')}|`);
    expect(systemTexts(h).some((m) => m.notePath === rel)).toBe(true);
    expect(manualSnapshot(fx.root)).toEqual(before);
  });

  it('a goal that does not finish done is fonte: modello and links no Decision', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true, goalMaxCycles: 1 });
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    const [file] = goalNotes(fx);
    const { data, body } = parseFrontmatter(fx.read(`_cuckCoDe/Goals/${file}`));
    expect(data).toMatchObject({ esito: 'max_cycles', fonte: 'modello' });
    expect(body).not.toContain('Decisione:');
  });

  it('/approve is itself a goal: its note links the approved plan once (goal text link + approved note)', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    const planRel = await plan(h);
    await h.runner.submit('/approve');
    expect(goalNotes(fx)).toHaveLength(1);
    const body = parseFrontmatter(fx.read(`_cuckCoDe/Goals/${goalNotes(fx)[0]}`)).body;
    expect(body.match(/- Piano:/g)).toHaveLength(1);
    expect(body).toContain(`- Piano: [[${planRel.replace(/\.md$/, '')}|`);
  });

  it('links the Fix saved while the goal ran and the plan notes cited in the goal text (the missing one is dropped)', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    const planRel = await plan(h);
    const goal = h.runner.submit(`/goal [[goal]] crea goal.txt seguendo [[${planRel.replace(/\.md$/, '')}|il piano]] e [[_cuckCoDe/Plans/2026-01-01-inesistente]]`);
    await waitFor(() => h.runner.getState().running);
    h.vault!.addLesson(buildProposalDraft({ category: 'Fixes', title: 'Fix durante il goal', content: 'corretto', linkNotes: [], project: 'ws' }));
    await goal;
    const [file] = goalNotes(fx);
    const body = parseFrontmatter(fx.read(`_cuckCoDe/Goals/${file}`)).body;
    expect(body).toContain(`- Piano: [[${planRel.replace(/\.md$/, '')}|`);
    expect(body.match(/- Piano:/g)).toHaveLength(1); // only the existing cited note is listed
    expect(body).not.toMatch(/- Piano:.*inesistente/);
    expect(body).toMatch(/- Fix: \[\[_cuckCoDe\/Fixes\/[^\]|]+\|/);
  });

  it('a goal started after another prompt does not link the earlier approved plan', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    await plan(h);
    await h.runner.submit('/approve');
    await h.runner.submit('ciao');
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    const file = goalNotes(fx).find((f) => f.includes('crea-goal-txt'))!; // the first note belongs to the /approve goal
    expect(goalNotes(fx)).toHaveLength(2);
    expect(parseFrontmatter(fx.read(`_cuckCoDe/Goals/${file}`)).body).not.toContain('- Piano:');
  });

  it('nothing is written to the vault when it is not writable, and the workspace report still is', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    vi.spyOn(h.vault!, 'isWritable').mockReturnValue(false);
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(goalNotes(fx)).toEqual([]);
    expect(h.exists(h.runner.getState().goal!.reportPath!)).toBe(true);

    const none = createHarness(mock, { goalAutoApprove: true });
    harnesses.push(none);
    await none.runner.submit('/goal [[goal]] crea goal.txt');
    expect(none.runner.getState().goal?.phase).toBe('done');
    expect(none.exists(none.runner.getState().goal!.reportPath!)).toBe(true);
  });

  it('a failure writing the goal note never breaks the goal', async () => {
    const { h, fx } = await setupVault({ goalAutoApprove: true });
    vi.spyOn(h.vault!, 'createWorkNote').mockRejectedValue(new Error('disco pieno'));
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(h.runner.getState().goal?.phase).toBe('done');
    expect(goalNotes(fx)).toEqual([]);
    expect(h.exists(h.runner.getState().goal!.reportPath!)).toBe(true);
  });
});
