// Compaction keeps the objective, the current instruction and the verified state (deterministic <stato_compito> block),
// across several compactions, in every compaction path. Scripted mock on an ephemeral port + fixture vault in a temp dir.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/main/agent/chat-types';
import { buildSystemPrompt, buildGoalContinuePrompt, GOAL_COMPLETE } from '../src/main/agent/prompts';
import { CHARS_PER_TOKEN, estimateTokens } from '../src/main/agent/context';
import { buildStateMessage, buildTaskStateBlock, ARCHIVE_REFS_MAX } from '../src/main/agent/task-state';
import { diffVaultContext } from '../src/main/vault/injector';
import { createHarness, type Harness } from './helpers/harness';
import { startScriptedMock, type ScriptedMock, type ScriptedRequest, type ScriptedStep } from './helpers/scripted-mock';
import { createFixtureVault, makeVaultService, type FixtureVault } from './helpers/vault-fixture';

const GOAL = `Costruisci il motore di calcolo con parser, CLI e test. ${'Requisito dettagliato con vincoli precisi. '.repeat(40)} REQUISITO-FINALE-ZETA: exit 2 su argomenti mancanti.`;
const BASE = { goalAutoApprove: true, goalFreshEyesAudit: false } as const;
const STATE = '<stato_compito>';

const lastUser = (req: ScriptedRequest): string => {
  for (let i = req.messages.length - 1; i >= 0; i--) if (req.messages[i].role === 'user') return String(req.messages[i].content ?? '');
  return '';
};
const stateBlocks = (req: ScriptedRequest): string[] =>
  req.messages.filter((m) => m.role === 'user' && String(m.content ?? '').startsWith(STATE)).map((m) => String(m.content));
const systemOf = (req: ScriptedRequest): string => String(req.messages[0]?.content ?? '');
/** Compaction summary requests (the goal report also makes a tool-less call for its own model summary). */
const isSummaryCall = (r: ScriptedRequest): boolean => !r.tools && String(r.messages[0]?.content ?? '').includes('comprime lo stato');
const POINTER_RE = /vault_read\(\{path:"([^"]+)", heading:"(Turno \d+)"\}\)/g;

describe('compaction state block', () => {
  let script: (req: ScriptedRequest, n: number) => ScriptedStep = () => ({ text: 'ok' });
  let mock: ScriptedMock;
  const harnesses: Harness[] = [];
  const fixtures: FixtureVault[] = [];
  beforeAll(async () => {
    // n = index of the request inside THIS test (the mock's own counter keeps running across tests)
    mock = await startScriptedMock((req) => script(req, mock.requests.length - 1));
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(() => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    while (fixtures.length) fixtures.pop()?.cleanup();
    mock.requests.length = 0;
  });

  async function make(overrides: Parameters<typeof createHarness>[1] = {}, withVault = true): Promise<{ h: Harness; fx: FixtureVault | null }> {
    const fx = withVault ? createFixtureVault() : null;
    if (fx) fixtures.push(fx);
    const h = createHarness(mock, { ...BASE, ...overrides }, fx ? { vaultRoot: fx.root } : {});
    harnesses.push(h);
    if (fx) await h.vault!.select();
    return { h, fx };
  }

  /** A goal run of ~20 rounds that edits a file, fails a check, then reads many big files (each ≈ 1.5k tokens): several compactions. */
  const BIG = 14;
  function goalScript(h: Harness): void {
    for (let i = 0; i < BIG; i++) fs.writeFileSync(path.join(h.root, `big${i}.txt`), `contenuto-${i} ${'riga di lavoro piena di dettagli\n'.repeat(110)}`);
    script = (req, n) => {
      if (lastUser(req).includes('AUDIT OBBLIGATORIO')) return { text: `Audit superato. ${GOAL_COMPLETE}` };
      if (n === 0) return { toolCalls: [{ name: 'update_todo', args: { items: ['Parser', 'CLI', 'Test', 'Report'].map((title, i) => ({ title, status: i === 0 ? 'in_progress' : 'pending' })) } }] };
      if (n === 1) return { toolCalls: [{ name: 'run_command', args: { command: 'node -e "process.exit(3)"' } }] };
      if (n === 2) return { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'ciao\n' } }] };
      if (n < 3 + BIG) return { toolCalls: [{ name: 'read_file', args: { path: `big${n - 3}.txt` } }] };
      return { text: `Fatto. ${GOAL_COMPLETE}` };
    };
  }

  /** Requests issued while the goal was running whose history starts with a (new) state block, in order. */
  function compactionSnapshots(): ScriptedRequest[] {
    const out: ScriptedRequest[] = [];
    let prev = '';
    for (const req of mock.requests) {
      const blocks = stateBlocks(req);
      if (blocks.length === 0 || !systemOf(req).includes('OBIETTIVO DEL GOAL (verbatim')) continue;
      if (blocks[0] !== prev) out.push(req);
      prev = blocks[0];
    }
    return out;
  }

  const archiveFiles = (fx: FixtureVault): string[] => {
    const dir = path.join(fx.root, '_cuckCoDe', 'Sessions');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')) : [];
  };
  const totalOf = (block: string): number => (block.match(POINTER_RE) ?? []).length + Number(/altri (\d+) turni più vecchi/.exec(block)?.[1] ?? 0);

  it('long /goal with lossless archive: after EVERY compaction the goal is in the system prompt and the state block holds the real state, with resolvable pointers', async () => {
    const { h, fx } = await make({}, true);
    goalScript(h);
    h.nCtx.value = 12_000;
    await h.runner.submit(`/goal ${GOAL}`);

    expect(h.runner.getState().goal?.phase).toBe('done');
    const snaps = compactionSnapshots();
    expect(snaps.length, 'compactions during the goal').toBeGreaterThanOrEqual(3);
    expect(h.runner.getState().context.compactions).toBeGreaterThanOrEqual(3);
    // lossless: no LLM summary request (summary requests carry no tools)
    expect(mock.requests.filter(isSummaryCall).length).toBe(0);

    const totals: number[] = [];
    for (const [i, req] of snaps.entries()) {
      const label = `compaction #${i + 1}`;
      const system = systemOf(req);
      expect(system, `${label}: goal verbatim in the system prompt`).toContain(`OBIETTIVO DEL GOAL (verbatim, non perderlo mai):\n${GOAL}`);
      const blocks = stateBlocks(req);
      expect(blocks, `${label}: exactly one state block`).toHaveLength(1);
      const block = blocks[0];
      expect(block, label).toMatch(/^<stato_compito>\nFotografia presa dal programma alla compattazione \d+/);
      expect(block, `${label}: points to the system prompt instead of repeating the goal`).toContain('Obiettivo: vedi «OBIETTIVO DEL GOAL» nel prompt di sistema');
      expect(block).not.toContain('REQUISITO-FINALE-ZETA');
      expect(block, `${label}: full checklist with ids`).toMatch(/- \[[^\]]+\] (?:in_progress|pending|done): (?:Parser|CLI|Test|Report)/);
      expect(block.match(/- \[[^\]]+\] (?:in_progress|pending|done): /g)?.length).toBe(4);
      expect(block, `${label}: current instruction`).toContain('Istruzione corrente');
      expect(block, `${label}: last verification`).toMatch(/Ultima verifica: `node -e "process\.exit\(3\)"` → FAIL/);
      expect(block, `${label}: edits after the last verification`).toContain('Modifiche dopo l’ultima verifica: sì (a.txt)');
      expect(block, `${label}: failed attempts`).toContain('Tentativi falliti (non ripeterli):');
      expect(block).toContain('File modificati: a.txt');
      expect(block).toContain('File letti');
      expect(block).toContain('NON ricostruirlo a memoria');
      expect(block).not.toMatch(/nulla è andato perso/i);
      expect([...block.matchAll(POINTER_RE)].length, `${label}: archive pointers`).toBeGreaterThan(0);
      totals.push(totalOf(block));
    }
    // the registry is cumulative: it only grows, and the last block accounts for EVERY archived turn
    expect(totals).toEqual([...totals].sort((a, b) => a - b));
    const archived = archiveFiles(fx!).map((f) => fs.readFileSync(path.join(fx!.root, '_cuckCoDe', 'Sessions', f), 'utf8'));
    const turnCount = archived.reduce((n, t) => n + (t.match(/^### Turno \d+/gm) ?? []).length, 0);
    expect(totals.at(-1)).toBe(turnCount);
    // pointers say what each turn was (the cycle), not the first characters of an internal prompt
    expect(stateBlocks(snaps.at(-1)!)[0]).toMatch(/\)\s—\sciclo 1/);
    // regenerable state is never archived as a turn
    for (const text of archived) {
      expect(text).not.toContain(STATE);
      expect(text).not.toContain('Fotografia presa dal programma');
      expect(text).not.toContain('[RIEPILOGO DEL CONTESTO PRECEDENTE]');
    }
    // every pointer of every block resolves, and its first page is the turn itself, not the goal text
    const seen = new Set<string>();
    for (const req of snaps) {
      for (const m of stateBlocks(req)[0].matchAll(POINTER_RE)) {
        const key = `${m[1]}#${m[2]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const page = await h.vault!.toolRead(m[1], m[2]);
        expect(page, key).toContain('### Turno');
        expect(page, key).not.toContain('REQUISITO-FINALE-ZETA');
      }
    }
    expect(seen.size).toBeGreaterThan(0);

    // the goal is over: the block in the history must not keep pointing to a system-prompt section that no longer exists
    const live = (h.runner as unknown as { messages: ChatMessage[] }).messages.filter((m) => m.content.startsWith(STATE));
    expect(live).toHaveLength(1);
    expect(live[0].content).not.toContain('Obiettivo: vedi');

    // after the goal: no goal section in the system prompt, no stale objective in the state block
    mock.requests.length = 0;
    await h.runner.submit('ciao, come siamo messi?');
    const after = mock.requests.at(-1)!;
    expect(systemOf(after)).not.toContain('OBIETTIVO DEL GOAL');
    for (const b of stateBlocks(after)) {
      expect(b).not.toContain('Obiettivo: vedi');
      expect(b).not.toContain('REQUISITO-FINALE-ZETA');
    }
    expect(stateBlocks(after)).toHaveLength(1);
  });

  it('long /goal without the vault archive (lossless OFF): the state block still leads every compaction, rebuilt by the program, no LLM call, no invented archive', async () => {
    const { h } = await make({ vaultLosslessCompact: false }, false);
    goalScript(h);
    h.nCtx.value = 10_000; // small enough that trimming old tool outputs (stage 1) alone cannot make room: the summary path runs
    await h.runner.submit(`/goal ${GOAL}`);

    expect(h.runner.getState().goal?.phase).toBe('done');
    const snaps = compactionSnapshots();
    expect(snaps.length).toBeGreaterThanOrEqual(3);
    expect(mock.requests.filter(isSummaryCall).length, 'an active /goal never pays for an LLM summary').toBe(0);
    for (const [i, req] of snaps.entries()) {
      const label = `compaction #${i + 1}`;
      expect(systemOf(req), label).toContain(`OBIETTIVO DEL GOAL (verbatim, non perderlo mai):\n${GOAL}`);
      const blocks = stateBlocks(req);
      expect(blocks, label).toHaveLength(1);
      expect(req.messages[1].content, `${label}: the state block leads the history`).toBe(blocks[0]);
      expect(blocks[0]).toContain('Obiettivo: vedi «OBIETTIVO DEL GOAL»');
      expect(blocks[0]).toContain('Modifiche dopo l’ultima verifica: sì (a.txt)');
      expect(blocks[0]).toContain('Archivio: nessuno.');
      expect(blocks[0]).not.toContain('vault_read(');
      expect(blocks[0]).not.toMatch(/nulla è andato perso/i);
    }
  });

  it.each([
    ['lossless archive', true],
    ['LLM summary', false],
  ])('plain turn (%s): the latest user request survives a compaction verbatim, the summary (if any) is labelled unverified', async (_name, lossless) => {
    const { h, fx } = await make({ vaultLosslessCompact: lossless }, lossless);
    const REQUEST = `[[richiesta]] Sistema il parser: ${'dettaglio-univoco-della-richiesta '.repeat(30)} FINE-RICHIESTA`;
    for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(h.root, `f${i}.txt`), `dati ${i}\n`);
    script = (req, n) => {
      if (!req.tools) return { text: 'Riepilogo del modello: lavoro in corso.' };
      if (lastUser(req).includes('[[richiesta]]') && n < 9) return { toolCalls: [{ name: 'read_file', args: { path: `f${n}.txt` } }] };
      return { text: 'fatto' };
    };
    await h.runner.submit(REQUEST);
    await h.runner.submit('/compact');
    expect(h.runner.getState().context.compactions).toBe(1);
    mock.requests.length = 0;
    await h.runner.submit('e adesso?');
    const req = mock.requests.at(-1)!;
    const blocks = stateBlocks(req);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain(`Ultima richiesta dell’utente (testo integrale):\n${REQUEST}`);
    if (lossless) {
      expect(blocks[0]).toContain('vault_read({path:"_cuckCoDe/Sessions/');
      expect(blocks[0]).not.toContain('Riassunto del modello');
      expect(archiveFiles(fx!).length).toBe(1);
    } else {
      expect(blocks[0]).toContain('Riassunto del modello (non verificato):\nRiepilogo del modello: lavoro in corso.');
      expect(blocks[0].indexOf('Riassunto del modello')).toBeGreaterThan(blocks[0].indexOf('</stato_compito>'));
    }
  });

  it('nothingToSummarize and overflow-drop paths keep exactly one current state block', async () => {
    type Internals = {
      messages: ChatMessage[];
      state: { todos: Array<{ id: string; title: string; status: string }> };
      compact(force: boolean, signal: AbortSignal): Promise<boolean>;
    };
    const { h } = await make({ vaultLosslessCompact: false }, false);
    const r = h.runner as unknown as Internals;
    r.state.todos = [{ id: 'todo-1', title: 'Voce attuale', status: 'in_progress' }];
    const stale = buildStateMessage('<stato_compito>\nstato vecchio da sostituire\n</stato_compito>', 'riassunto precedente');
    const blocks = () => r.messages.filter((m) => m.content.startsWith(STATE));

    // 1) nothing to summarise, nothing overflowing: untouched, no block invented
    r.messages = [{ role: 'user', content: 'ciao' }, { role: 'assistant', content: 'ciao a te' }];
    expect(await r.compact(true, new AbortController().signal)).toBe(false);
    expect(blocks()).toHaveLength(0);

    // 2) head = the old state block only, window nearly full: the drop removes it, a fresh single block comes back (summary carried, labelled)
    h.nCtx.value = 1900;
    r.messages = [stale, { role: 'user', content: 'richiesta recente' }, { role: 'assistant', content: 'x'.repeat(2000) }];
    expect(await r.compact(true, new AbortController().signal)).toBe(true);
    expect(blocks()).toHaveLength(1);
    expect(r.messages[0].content).toContain('Voce attuale');
    expect(r.messages[0].content).not.toContain('stato vecchio da sostituire');
    expect(r.messages[0].content).toContain('Riassunto del modello (non verificato):\nriassunto precedente');
    expect(mock.requests).toHaveLength(0); // no LLM call in these paths

    // 3) overflow after a normal compaction: a drop happens and the block is still there, once
    h.nCtx.value = 2600;
    r.messages = [stale];
    for (let i = 0; i < 12; i++) r.messages.push({ role: 'user', content: `domanda ${i} ${'testo '.repeat(120)}` }, { role: 'assistant', content: `risposta ${i} ${'testo '.repeat(120)}` });
    script = (req) => (req.tools ? { text: 'ok' } : { text: 'Riepilogo nuovo.' });
    expect(await r.compact(true, new AbortController().signal)).toBe(true);
    expect(blocks()).toHaveLength(1);
    expect(r.messages[0].content).toContain('Voce attuale');
    expect(r.messages[0].content).toContain('Riassunto del modello (non verificato):\nRiepilogo nuovo.');
    expect(r.messages[0].content).not.toContain('stato vecchio da sostituire');
  });

  it('after a mid-turn compaction the system prompt checklist and the per-turn working memory are rebuilt, not left frozen', async () => {
    type Internals = {
      messages: ChatMessage[];
      state: { todos: Array<{ id: string; title: string; status: string }> };
      workingMemory: { recordEdit(file: string, added: number, deleted: number): void };
      turnWorkingMemoryText: string;
      buildRequestMessages(): ChatMessage[];
      compact(force: boolean, signal: AbortSignal): Promise<boolean>;
    };
    const { h } = await make({ vaultLosslessCompact: false }, false);
    script = (req) => (req.tools ? { text: 'ok' } : { text: 'Riepilogo.' });
    const r = h.runner as unknown as Internals;
    r.state.todos = [{ id: 'todo-1', title: 'Voce di prova', status: 'pending' }];
    r.messages = [{ role: 'user', content: 'inizio' }];
    for (let i = 0; i < 10; i++) r.messages.push({ role: 'assistant', content: `r${i}` }, { role: 'user', content: `u${i}` });
    expect(r.buildRequestMessages()[0].content).toContain('- [pending] Voce di prova'); // frozen at the start of the turn
    r.turnWorkingMemoryText = '<session_working_memory>snapshot vecchio</session_working_memory>';
    // work done during the turn, before the compaction
    r.state.todos = [{ id: 'todo-1', title: 'Voce di prova', status: 'done' }];
    r.workingMemory.recordEdit('src/nuovo.ts', 7, 1);
    expect(await r.compact(true, new AbortController().signal)).toBe(true);
    const request = r.buildRequestMessages();
    expect(request[0].content).toContain('- [done] Voce di prova');
    expect(request[0].content).not.toContain('- [pending] Voce di prova');
    expect(r.turnWorkingMemoryText).toContain('src/nuovo.ts (+7/-1)');
    expect(r.turnWorkingMemoryText).not.toContain('snapshot vecchio');
  });

  it('the registry of archived turns is persisted with the chat and restored (back-compatible when missing)', async () => {
    const { h, fx } = await make({}, true);
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(h.root, `f${i}.txt`), `dati ${i}\n`);
    script = (req, n) => (lastUser(req).includes('[[giri]]') && n < 4 ? { toolCalls: [{ name: 'read_file', args: { path: `f${n}.txt` } }] } : { text: 'ok' });
    await h.runner.submit('[[giri]] leggi i file');
    await h.runner.submit('seconda richiesta');
    await h.runner.submit('/compact');
    const turns = archiveFiles(fx!).length;
    expect(turns).toBe(1);
    await (h.runner as unknown as { flushSave(): Promise<void> }).flushSave();
    const active = await h.chats.list(h.root);
    expect(active.length).toBeGreaterThan(0);
    const file = await h.chats.load(h.root, active[0].id);
    expect(file.archive?.length).toBeGreaterThan(0);
    expect(file.archive?.[0]).toMatchObject({ path: expect.stringMatching(/^_cuckCoDe\/Sessions\/.+\.md$/), turn: 1 });
    expect(file.archive!.length).toBeLessThanOrEqual(ARCHIVE_REFS_MAX);
    await h.runner.openChat(file);
    mock.requests.length = 0;
    await h.runner.submit('/compact');
    // reopened chat keeps pointing to the first compaction
    await h.runner.submit('ancora');
    expect(stateBlocks(mock.requests.at(-1)!)[0] ?? '').toContain(file.archive![0].path);
  });

  it('usedTokens counts the per-turn extras and the tool schemas (they used to be invisible to the compaction trigger)', async () => {
    type Internals = { messages: ChatMessage[]; turnWorkingMemoryText: string; usedTokens(): number; toolSchemaTokens(): number; systemPrompt(): string };
    const { h } = await make({}, false);
    const r = h.runner as unknown as Internals;
    r.messages = [{ role: 'user', content: 'ciao' }, { role: 'assistant', content: 'salve' }, { role: 'user', content: 'e poi?' }];
    const naive = estimateTokens([{ role: 'system', content: r.systemPrompt() }, ...r.messages]);
    const schemas = r.toolSchemaTokens();
    expect(schemas).toBeGreaterThan(800);
    const plain = r.usedTokens();
    expect(plain).toBeGreaterThanOrEqual(naive + schemas - 5);
    r.turnWorkingMemoryText = 'x'.repeat(3600); // a 1000-token per-turn block appended to the last user message
    expect(r.usedTokens() - plain).toBeGreaterThanOrEqual(990);
  });

  it('the vault block already in the system prompt is not sent again in the last user message', async () => {
    const { h } = await make({}, true);
    script = () => ({ text: 'ok' });
    await h.runner.submit('migliora il contrasto dei colori dei pulsanti nella landing page');
    await h.runner.submit('migliora il contrasto dei colori dei pulsanti e la tipografia della landing page');
    const req = mock.requests.at(-1)!;
    const headers = systemOf(req).match(/^### .+ — fonte: .+$/gm) ?? [];
    expect(headers.length).toBeGreaterThan(0);
    const tail = lastUser(req);
    for (const hd of headers) expect(tail, hd).not.toContain(hd);
  });

  it('fixed overhead of a typical goal (2000-char goal text, 8 todos, real vault block): before vs after', async () => {
    const goal = ('Costruisci il motore di calcolo con parser, CLI e test. ' + 'Requisito dettagliato con vincoli precisi. '.repeat(40)).slice(0, 2000);
    const todos = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, title: `Modulo numero ${i} con una descrizione realistica del lavoro`, status: (i < 3 ? 'done' : i === 3 ? 'in_progress' : 'pending') as 'done' | 'pending' | 'in_progress' }));
    const fx = createFixtureVault();
    fixtures.push(fx);
    const { vault } = await makeVaultService(fx.root);
    const turn = await vault.prepareTurn({ prompt: 'migliora il contrasto dei colori e la tipografia dei pulsanti, errore TS2322', files: [], modifyingCode: true });
    const vaultText = turn?.text ?? '';
    const t = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);
    const system = buildSystemPrompt({ mode: 'goal', workspace: 'C:\\proj', todos, vault: { active: true, context: vaultText }, goal });
    const cycle = buildGoalContinuePrompt(todos);
    const state = buildTaskStateBlock({
      goal: { cycle: 7, maxCycles: 30, phase: 'working', text: goal },
      userRequest: `/goal ${goal}`,
      instruction: cycle,
      todos,
      edited: ['a', 'b', 'c', 'd'].map((n) => ({ file: `src/${n}.ts`, added: 20, deleted: 4 })),
      verification: { command: 'npm test', ok: false, timedOut: false, tail: 'error TS2322: bad' },
      editedAfterVerification: ['src/a.ts'],
      failed: [{ command: 'npm test', error: 'error TS2322: bad', count: 1 }],
      filesRead: ['src/a.ts', 'src/b.ts'],
      lastNote: '',
      archive: Array.from({ length: 6 }, (_, i) => ({ path: '_cuckCoDe/Sessions/2026-12-12-proj.md', turn: i + 1, label: `ciclo ${i + 1}`, at: 1 })),
      compactions: 1,
    });
    const delta = diffVaultContext(vaultText, vaultText); // same notes as the system block -> nothing re-sent
    const after = { system: t(system), cycle: t(cycle), state: t(state), vaultDelta: t(delta) };
    const total = after.system + after.cycle + after.state + after.vaultDelta;
    // Same scenario measured on the baseline commit 1d5b894: system 2707 + cycle prompt 745 (goal repeated) + summary/pin/index/notes head 1344
    // (goal pinned again) + vault block re-sent 552 = 5348 tokens, per request after a compaction.
    const BASELINE = { system: 2707, cycle: 745, head: 1344, vaultResent: 552, total: 5348 };
    if (process.env.OVERHEAD_OUT) fs.writeFileSync(process.env.OVERHEAD_OUT, JSON.stringify({ baseline: BASELINE, after: { ...after, total } }));
    expect(delta).toBe('');
    expect(after.cycle).toBeLessThan(BASELINE.cycle / 2);
    expect(total).toBeLessThan(BASELINE.total);
    vault.dispose();
  });
});
