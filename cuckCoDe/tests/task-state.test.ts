// Deterministic compaction state block + vault delta: pure unit tests (no server, no vault on disk).
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/main/agent/chat-types';
import { CHARS_PER_TOKEN } from '../src/main/agent/context';
import {
  buildStateMessage,
  buildTaskStateBlock,
  GOAL_PLACEHOLDER,
  internalTurnLabel,
  isStateMessage,
  modelSummaryOf,
  sanitizeArchiveRefs,
  TASK_STATE_MAX_TOKENS,
  TASK_STATE_RULE,
  type ArchiveRef,
  type TaskStateInput,
} from '../src/main/agent/task-state';
import { buildSystemPrompt, GOAL_SECTION_HEADER } from '../src/main/agent/prompts';
import { diffVaultContext, VAULT_DELTA_MAX_TOKENS } from '../src/main/vault/injector';
import { estimateTokens } from '../src/main/agent/context';
import { createFixtureVault, makeVaultService } from './helpers/vault-fixture';

const SECTION_ORDER = [
  'Obiettivo:',
  'Istruzione corrente',
  'Checklist (',
  'File modificati:',
  'Ultima verifica:',
  'Modifiche dopo l’ultima verifica:',
  'Tentativi falliti (non ripeterli):',
  'File letti',
  'Tua ultima nota (non verificata):',
  'Archivio dei turni compattati',
  TASK_STATE_RULE,
];

const refs = (n: number, path = '_cuckCoDe/Sessions/2026-12-12-p.md'): ArchiveRef[] =>
  Array.from({ length: n }, (_, i) => ({ path, turn: i + 1, label: `ciclo ${i + 1}`, at: 1 }));

const base = (over: Partial<TaskStateInput> = {}): TaskStateInput => ({
  goal: { cycle: 4, maxCycles: 30, phase: 'working', text: 'Costruisci il motore di calcolo con parser, CLI e test di regressione completi.' },
  userRequest: '/goal Costruisci il motore',
  instruction: 'Continua autonomamente verso il completamento.\nL’obiettivo integrale è nella sezione del prompt di sistema.\n',
  todos: [
    { id: 'todo-1', title: 'Parser', status: 'done' },
    { id: 'todo-2', title: 'CLI', status: 'in_progress' },
    { id: 'todo-3', title: 'Test', status: 'pending' },
  ],
  edited: [{ file: 'src/parser.ts', added: 40, deleted: 2 }],
  verification: { command: 'npm test', ok: false, timedOut: false, tail: 'TAP\n# pass 30\n# fail 2' },
  editedAfterVerification: ['src/cli.ts'],
  failed: [{ command: 'npm test', error: 'AssertionError: atteso 2', count: 3 }],
  filesRead: ['src/parser.ts', 'README.md'],
  lastNote: 'Mancano i casi CSV con virgolette.',
  archive: refs(3),
  compactions: 2,
  ...over,
});

describe('buildTaskStateBlock', () => {
  it('renders every section, in the specified order, from the given state only', () => {
    const block = buildTaskStateBlock(base());
    expect(block.startsWith('<stato_compito>')).toBe(true);
    expect(block.endsWith('</stato_compito>')).toBe(true);
    const at = SECTION_ORDER.map((s) => block.indexOf(s));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(block).toContain('Obiettivo: vedi «OBIETTIVO DEL GOAL» nel prompt di sistema (ciclo 4/30, fase working).');
    expect(block).toContain('- [todo-1] done: Parser'); // a short checklist is listed in full, done items included
    expect(block).toContain('- [todo-2] in_progress: CLI');
    expect(block).toContain('File modificati: src/parser.ts (+40/-2)');
    expect(block).toContain('Ultima verifica: `npm test` → FAIL');
    expect(block).toContain('# fail 2');
    expect(block).toContain('Modifiche dopo l’ultima verifica: sì (src/cli.ts)');
    expect(block).toContain('- `npm test` (3x): AssertionError: atteso 2');
    expect(block).toContain('File letti (solo i nomi, il contenuto non è più nel contesto): src/parser.ts, README.md');
    expect(block).toContain('vault_read({path:"_cuckCoDe/Sessions/2026-12-12-p.md", heading:"Turno 3"}) — ciclo 3');
  });

  it('never repeats the goal text; without a goal it carries the latest user request verbatim (clipped head+tail with a marker)', () => {
    const goal = base().goal!;
    const withGoal = buildTaskStateBlock(base({ instruction: `Obiettivo: ${goal.text}\nContinua.` }));
    expect(withGoal).not.toContain(goal.text);
    expect(withGoal).toContain(`Obiettivo: ${GOAL_PLACEHOLDER}`);

    const request = 'Sistema il bug del parser. Dettaglio unico-alfa.';
    const plain = buildTaskStateBlock(base({ goal: null, userRequest: request, instruction: request }));
    expect(plain).toContain(`Ultima richiesta dell’utente (testo integrale):\n${request}`);
    expect(plain).toContain('Istruzione corrente: è la richiesta dell’utente qui sopra.');
    expect(plain).not.toContain('Obiettivo: vedi');

    const long = `INIZIO-RICHIESTA ${'parola '.repeat(600)} FINE-RICHIESTA`;
    const clipped = buildTaskStateBlock(base({ goal: null, userRequest: long, instruction: long }));
    expect(clipped).toContain('INIZIO-RICHIESTA');
    expect(clipped).toContain('FINE-RICHIESTA');
    expect(clipped).toMatch(/\[… \d+ caratteri omessi …\]/);
  });

  it('strips the repeated checklist out of the instruction (the block lists it once, in full)', () => {
    const block = buildTaskStateBlock(
      base({ instruction: 'Continua.\nChecklist corrente:\n- [done] Parser\n- [pending] CLI\nAggiorna update_todo.' }),
    );
    expect(block).toContain('Aggiorna update_todo.');
    expect(block).not.toContain('- [done] Parser');
    expect(block).toContain('[checklist: vedi sotto]');
  });

  it('keeps every open item when the checklist is over budget, summarising the done ones', () => {
    const todos = Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, title: `Voce ${i} ${'x'.repeat(100)}`, status: i < 30 ? ('done' as const) : ('pending' as const) }));
    const block = buildTaskStateBlock(base({ todos }));
    for (let i = 30; i < 40; i++) expect(block).toContain(`[t${i}] pending`);
    expect(block).toContain('Checklist (30/40 completate):');
    expect(block).toContain('(+30 completate non elencate)');
    expect(block).not.toContain('[t3] done');
  });

  it('reports an empty checklist, no verification and no archive honestly instead of inventing state', () => {
    const block = buildTaskStateBlock(base({ todos: [], verification: null, editedAfterVerification: [], edited: [], failed: [], filesRead: [], lastNote: '', archive: [], compactions: 0 }));
    expect(block).toContain('Checklist: vuota (nessuna voce definita).');
    expect(block).toContain('Ultima verifica: nessun comando registrato.');
    expect(block).toContain('Modifiche dopo l’ultima verifica: no');
    expect(block).toContain('File modificati: nessuno.');
    expect(block).not.toContain('Tentativi falliti');
    expect(block).not.toContain('Archivio');
  });

  it('distinguishes PASS / FAIL / TIMEOUT and "modifiche dopo" sì / no', () => {
    const pass = buildTaskStateBlock(base({ verification: { command: 'npm run build', ok: true, timedOut: false, tail: 'ok' }, editedAfterVerification: [] }));
    expect(pass).toContain('Ultima verifica: `npm run build` → PASS');
    expect(pass).toContain('Modifiche dopo l’ultima verifica: no');
    const timeout = buildTaskStateBlock(base({ verification: { command: 'node srv.js', ok: false, timedOut: true, tail: '' } }));
    expect(timeout).toContain('→ TIMEOUT');
  });

  it('lists the last 10 archived turns and counts the older ones with their files; never claims nothing was lost', () => {
    const old = refs(8, '_cuckCoDe/Sessions/2026-12-11-p.md');
    const block = buildTaskStateBlock(base({ archive: [...old, ...refs(10)] }));
    expect(block.match(/vault_read\(\{path:/g)).toHaveLength(10);
    expect(block).toContain('altri 8 turni più vecchi in: _cuckCoDe/Sessions/2026-12-11-p.md');
    expect(block).not.toMatch(/nulla è andato perso/i);
    const none = buildTaskStateBlock(base({ archive: [], compactions: 3 }));
    expect(none).toContain('Archivio: nessuno.');
    expect(none).toContain('senza copia');
  });

  it(`stays within ~${TASK_STATE_MAX_TOKENS} tokens even with worst-case inputs`, () => {
    const huge = 'dato '.repeat(4000);
    const block = buildTaskStateBlock(
      base({
        goal: null,
        userRequest: huge,
        instruction: huge,
        todos: Array.from({ length: 60 }, (_, i) => ({ id: `todo-${i}`, title: huge, status: i % 2 ? ('done' as const) : ('pending' as const) })),
        edited: Array.from({ length: 80 }, (_, i) => ({ file: `src/modulo/lungo/percorso/file-${i}.ts`, added: 100, deleted: 100 })),
        verification: { command: huge, ok: false, timedOut: false, tail: huge },
        editedAfterVerification: Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`),
        failed: Array.from({ length: 8 }, (_, i) => ({ command: huge, error: huge, count: i + 1 })),
        filesRead: Array.from({ length: 40 }, (_, i) => `docs/lettura/molto/lunga/file-${i}.md`),
        lastNote: huge,
        archive: refs(200),
      }),
    );
    expect(Math.ceil(block.length / CHARS_PER_TOKEN)).toBeLessThanOrEqual(TASK_STATE_MAX_TOKENS);
    expect(block.endsWith('</stato_compito>')).toBe(true);
    expect(block).toContain(TASK_STATE_RULE);
  });
});

describe('state messages', () => {
  it('labels the model summary as unverified and recognises state blocks / legacy summaries', () => {
    const m = buildStateMessage('<stato_compito>\nx\n</stato_compito>', '  Riepilogo.  ');
    expect(m.role).toBe('user');
    expect(m.content).toBe('<stato_compito>\nx\n</stato_compito>\n\nRiassunto del modello (non verificato):\nRiepilogo.');
    expect(modelSummaryOf(m)).toBe('Riepilogo.');
    expect(buildStateMessage('<stato_compito>\nx\n</stato_compito>').content.includes('Riassunto')).toBe(false);
    const legacy: ChatMessage = { role: 'user', content: '[RIEPILOGO DEL CONTESTO PRECEDENTE]\nvecchio' };
    expect(isStateMessage(m)).toBe(true);
    expect(isStateMessage(legacy)).toBe(true);
    expect(isStateMessage({ role: 'user', content: 'ciao' })).toBe(false);
    expect(isStateMessage({ role: 'assistant', content: '<stato_compito>' })).toBe(false);
  });

  it('classifies internal prompts by kind and leaves real requests alone', () => {
    expect(internalTurnLabel('[VERIFICA OBBLIGATORIA PRIMA DI CONCLUDERE]\n...')).toBe('gate: verifica obbligatoria');
    expect(internalTurnLabel('AUDIT OBBLIGATORIO DI COMPLETAMENTO /GOAL:\n')).toBe('audit di completamento /goal');
    expect(internalTurnLabel('Continua autonomamente verso il completamento')).toBe('ciclo /goal');
    expect(internalTurnLabel('Aggiungi il tema scuro')).toBeNull();
  });

  it('sanitizeArchiveRefs keeps well-formed entries only (paths end up inside prompt text)', () => {
    const good = { path: '_cuckCoDe/Sessions/2026-12-12-p.md', turn: 3, label: 'ciclo 3', at: 5 };
    const out = sanitizeArchiveRefs([
      good,
      { ...good, path: '../../etc/passwd' },
      { ...good, path: '_cuckCoDe/Sessions/x".md' },
      { ...good, path: '_cuckCoDe/Sessions/a\nb.md' },
      { ...good, turn: 0 },
      null,
      'x',
    ]);
    expect(out).toEqual([good]);
    expect(sanitizeArchiveRefs(undefined)).toEqual([]);
  });
});

describe('goal section of the system prompt', () => {
  it('holds the goal verbatim while active and is absent otherwise', () => {
    const goal = `Implementa il motore.\n\nRequisito A.\n${'dettaglio '.repeat(100)}\nREQUISITO-FINALE.`;
    const withGoal = buildSystemPrompt({ mode: 'goal', workspace: 'C:\\ws', goal });
    expect(withGoal).toContain(`${GOAL_SECTION_HEADER}:\n${goal}`);
    expect(buildSystemPrompt({ mode: 'goal', workspace: 'C:\\ws', goal: null })).not.toContain('OBIETTIVO DEL GOAL');
    expect(buildSystemPrompt({ mode: 'code', workspace: 'C:\\ws' })).not.toContain('OBIETTIVO DEL GOAL');
  });

  it('clips a goal over 12k characters head+tail, keeping both ends', () => {
    const goal = `INIZIO-GOAL ${'riga lunga '.repeat(2000)} FINE-GOAL`;
    const p = buildSystemPrompt({ mode: 'goal', workspace: 'C:\\ws', goal });
    expect(p).toContain('INIZIO-GOAL');
    expect(p).toContain('FINE-GOAL');
    expect(p).toMatch(/\[… \d+ caratteri omessi …\]/);
  });
});

describe('diffVaultContext (per-turn vault delta)', () => {
  const item = (title: string, src: string, body: string) => `### ${title} — fonte: ${src}\n${body}`;
  const wrap = (...blocks: string[]) => `<vault_context trust="reference">\nnota\n${blocks.join('\n')}\n</vault_context>`;

  it('keeps only the items the system prompt block does not already hold', () => {
    const baseText = wrap('## Qualità codice & grafica', item('Contrasto', 'Web/Contrasto.md', 'contrasto 4.5:1'), item('Tipografia', 'Web/Tipografia.md', 'max due font'));
    const current = wrap(
      '## Qualità codice & grafica',
      item('Contrasto', 'Web/Contrasto.md', 'contrasto 4.5:1'),
      item('Tipografia', 'Web/Tipografia.md', 'max due font'),
      item('Nuova', 'Web/Nuova.md', 'contenuto nuovo'),
      '## Memoria errori (anti-loop)',
      item('Errore simile', 'Err/TS2322.md', 'correggi il tipo'),
    );
    const delta = diffVaultContext(current, baseText);
    expect(delta).toContain('<vault_context trust="reference">');
    expect(delta).toContain('</vault_context>');
    expect(delta).toContain('Nuova — fonte: Web/Nuova.md');
    expect(delta).toContain('Errore simile — fonte: Err/TS2322.md');
    expect(delta).toContain('## Qualità codice & grafica');
    expect(delta).toContain('## Memoria errori (anti-loop)');
    expect(delta).not.toContain('Contrasto');
    expect(delta).not.toContain('Tipografia');
    expect(diffVaultContext(baseText, baseText)).toBe('');
    expect(diffVaultContext('', baseText)).toBe('');
  });

  it(`caps the delta at ${VAULT_DELTA_MAX_TOKENS} tokens (whole items first)`, () => {
    const items = Array.from({ length: 12 }, (_, i) => item(`Nota ${i}`, `N/${i}.md`, `corpo ${i} ${'testo '.repeat(250)}`));
    const delta = diffVaultContext(wrap('## Qualità codice & grafica', ...items), '');
    expect(Math.ceil(delta.length / CHARS_PER_TOKEN)).toBeLessThanOrEqual(VAULT_DELTA_MAX_TOKENS);
    expect(delta).toContain('Nota 0');
    expect(delta).not.toContain('Nota 11');
    // a single oversized item is truncated rather than dropped
    const one = diffVaultContext(wrap('## Qualità codice & grafica', item('Enorme', 'N/e.md', 'parola '.repeat(4000))), '');
    expect(one).toContain('Enorme — fonte: N/e.md');
    expect(Math.ceil(one.length / CHARS_PER_TOKEN)).toBeLessThanOrEqual(VAULT_DELTA_MAX_TOKENS);
  });

  it('works on real injections: a turn on another topic re-sends none of the notes the base block already has', async () => {
    const fx = createFixtureVault();
    const { vault } = await makeVaultService(fx.root);
    const a = await vault.prepareTurn({ prompt: 'migliora il contrasto dei colori dei pulsanti', files: [], modifyingCode: true });
    const b = await vault.prepareTurn({ prompt: 'migliora il contrasto dei colori dei pulsanti e la tipografia', files: [], modifyingCode: true });
    expect(a?.text).toBeTruthy();
    expect(b?.text).toBeTruthy();
    const full = estimateTokens([{ role: 'user', content: b!.text }]);
    const delta = diffVaultContext(b!.text, a!.text);
    const sameHeaders = (a!.text.match(/^### .+ — fonte: .+$/gm) ?? []).filter((h) => delta.includes(h));
    expect(sameHeaders).toEqual([]);
    expect(estimateTokens([{ role: 'user', content: delta }])).toBeLessThan(full);
    vault.dispose();
    fx.cleanup();
  });
});
