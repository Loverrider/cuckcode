// Night shift (/goal non presidiato): bounded recovery, progress watch, deadline wrap-up, git checkpoints, final report.
// Scripted mock on an ephemeral port (never touches 127.0.0.1:8080).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GOAL_BLOCKED, GOAL_COMPLETE } from '../src/main/agent/prompts';
import { createHarness, git, type Harness, type HarnessOptions } from './helpers/harness';
import { startScriptedMock, type ScriptedMock, type ScriptedRequest, type ScriptedStep } from './helpers/scripted-mock';

const DEAD_URL = 'http://127.0.0.1:1';
const BASE = { goalAutoApprove: true, goalFreshEyesAudit: false } as const;

const lastUser = (req: ScriptedRequest): string => {
  for (let i = req.messages.length - 1; i >= 0; i--) if (req.messages[i].role === 'user') return String(req.messages[i].content ?? '');
  return '';
};
const callCount = (req: ScriptedRequest, tool: string): number =>
  req.messages.reduce((n, m) => {
    const calls = m.role === 'assistant' && Array.isArray(m.tool_calls) ? (m.tool_calls as Array<{ function: { name: string } }>) : [];
    return n + calls.filter((c) => c.function.name === tool).length;
  }, 0);
const isSummaryCall = (req: ScriptedRequest): boolean => String(req.messages[0]?.content ?? '').includes('cronista');
const SUMMARY: ScriptedStep = { text: '- Punto uno del riepilogo\n- Punto due' };

/** The happy path, derived from the history only (so a lost/failed request never desynchronises it). */
function happyPath(req: ScriptedRequest, onWrite?: () => void): ScriptedStep {
  if (isSummaryCall(req)) return SUMMARY;
  if (lastUser(req).includes('AUDIT OBBLIGATORIO')) return { text: `Audit superato. ${GOAL_COMPLETE}` };
  const todos = callCount(req, 'update_todo');
  if (todos === 0) return { toolCalls: [{ name: 'update_todo', args: { items: [{ title: 'Creare a.txt', status: 'in_progress' }] } }] };
  if (callCount(req, 'write_file') === 0) {
    onWrite?.();
    return { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'ciao\n' } }] };
  }
  if (todos === 1) return { toolCalls: [{ name: 'update_todo', args: { items: [{ title: 'Creare a.txt', status: 'done' }] } }] };
  return { text: `Fatto. ${GOAL_COMPLETE}` };
}

/** Fails the first cycle with the same read error three times (loop guard), then follows the happy path once the recovery prompt arrives. */
function loopThenHappy(req: ScriptedRequest): ScriptedStep {
  if (isSummaryCall(req)) return SUMMARY;
  const recovered = req.messages.some((m) => m.role === 'user' && String(m.content ?? '').includes('RECUPERO AUTOMATICO'));
  if (!recovered) return { toolCalls: [{ name: 'read_file', args: { path: 'absent.txt' } }] };
  return happyPath(req);
}

describe('/goal night shift', () => {
  let script: (req: ScriptedRequest, n: number) => ScriptedStep = () => ({ text: 'x' });
  let mock: ScriptedMock;
  const harnesses: Harness[] = [];
  beforeAll(async () => {
    mock = await startScriptedMock((req, n) => script(req, n));
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(() => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    mock.requests.length = 0;
  });
  const make = (overrides: Parameters<typeof createHarness>[1] = {}, extra: HarnessOptions = {}): Harness => {
    const h = createHarness(mock, { ...BASE, ...overrides }, extra);
    harnesses.push(h);
    return h;
  };
  const reports = (h: Harness): string[] => {
    const dir = path.join(h.root, '.cuckcode', 'reports');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^goal-\d{8}-\d{4}.*\.md$/.test(f)) : [];
  };
  const reportText = (h: Harness): string => fs.readFileSync(path.join(h.root, '.cuckcode', 'reports', reports(h)[0]), 'utf8');
  const systemTexts = (h: Harness): string[] => h.messages().flatMap((m) => (m.kind === 'system' ? [m.text] : []));

  describe('recovery from transient failures', () => {
    it('(i) a connection failure mid-goal recovers when ensureServerOnline resolves true, and the goal reaches done', async () => {
      const ensure = vi.fn(async (_timeoutMs: number) => {
        h.serverUrl.value = mock.url;
        return true;
      });
      const h = make({}, { runnerOptions: { ensureServerOnline: ensure, goalBackoffMs: [1, 1] } });
      script = (req) =>
        happyPath(req, () => {
          h.serverUrl.value = DEAD_URL; // llama-server "dies" right after this answer: the next request cannot connect
        });
      await h.runner.submit('/goal crea a.txt');

      expect(h.read('a.txt')).toBe('ciao\n');
      const goal = h.runner.getState().goal;
      expect(goal).toMatchObject({ phase: 'done', recoveries: 1 });
      expect(ensure).toHaveBeenCalledTimes(1);
      expect(ensure).toHaveBeenCalledWith(180_000);
      expect(systemTexts(h).some((t) => /Recupero automatico 1: server Qwen4 non raggiungibile/.test(t))).toBe(true);
      expect(mock.requests.some((r) => lastUser(r).includes('riprendi dal punto esatto'))).toBe(true);
    });

    it('a server that never comes back ends blocked with a clear reason, after the bounded backoff (probe via /health)', async () => {
      const h = make({}, { runnerOptions: { goalBackoffMs: [1, 1] } });
      script = (req) =>
        happyPath(req, () => {
          h.serverUrl.value = DEAD_URL;
        });
      await h.runner.submit('/goal crea a.txt');
      expect(h.runner.getState().goal).toMatchObject({ phase: 'blocked', recoveries: 1 });
      expect(reports(h)).toHaveLength(1);
      expect(reportText(h)).toMatch(/bloccato \(blocked\) — server Qwen4 non tornato online/);
    });

    it('(ii) a loop failure produces a recovery cycle with a change-of-strategy prompt instead of ending blocked', async () => {
      const h = make();
      script = loopThenHappy;
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal).toMatchObject({ phase: 'done', recoveries: 1 });
      expect(h.read('a.txt')).toBe('ciao\n');
      const recoveryReq = mock.requests.find((r) => lastUser(r).includes('RECUPERO AUTOMATICO'));
      expect(recoveryReq).toBeDefined();
      expect(lastUser(recoveryReq as ScriptedRequest)).toMatch(/stessi tool hanno restituito lo stesso errore/);
      expect(lastUser(recoveryReq as ScriptedRequest)).toMatch(/CAMBIA STRATEGIA/);
      expect(systemTexts(h).some((t) => /^Recupero automatico 1:/.test(t))).toBe(true);
    });

    it('(iii) goalAutoRecover=false keeps the legacy behaviour: the failed turn ends the goal as blocked', async () => {
      const h = make({ goalAutoRecover: false });
      script = loopThenHappy;
      await h.runner.submit('/goal crea a.txt');

      const goal = h.runner.getState().goal;
      expect(goal?.phase).toBe('blocked');
      expect(goal?.recoveries ?? 0).toBe(0);
      expect(mock.requests.some((r) => lastUser(r).includes('RECUPERO AUTOMATICO'))).toBe(false);
      expect(h.exists('a.txt')).toBe(false);
    });

    it('the recovery budget is bounded: 3 recoveries in a row without progress end blocked', async () => {
      const h = make();
      script = (req) => (isSummaryCall(req) ? SUMMARY : { toolCalls: [{ name: 'read_file', args: { path: 'absent.txt' } }] });
      await h.runner.submit('/goal crea a.txt');
      expect(h.runner.getState().goal).toMatchObject({ phase: 'blocked', recoveries: 3 });
      expect(reportText(h)).toMatch(/recuperi automatici esauriti \(3\)/);
    });

    it('the progress watch: text-only cycles trigger strategy changes, then end blocked after 8 cycles without progress', async () => {
      const h = make();
      script = (req) => (isSummaryCall(req) ? SUMMARY : { text: 'Sto valutando come procedere.' });
      await h.runner.submit('/goal fai qualcosa');
      const goal = h.runner.getState().goal;
      expect(goal).toMatchObject({ phase: 'blocked', recoveries: 2, cycle: 9 });
      expect(mock.requests.filter((r) => lastUser(r).includes('RECUPERO AUTOMATICO'))).not.toHaveLength(0);
      expect(reportText(h)).toMatch(/nessun progresso per 8 cicli/);
    });
  });

  describe('KV-cache prefix stability', () => {
    it('within a turn the last user message stays byte-identical across tool rounds, even after update_todo', async () => {
      const h = make();
      script = (req) => happyPath(req);
      await h.runner.submit('/goal crea a.txt');
      expect(h.runner.getState().goal?.phase).toBe('done');

      // Group the agent requests by the position of their last user message: every request of the same turn
      // must send that message unchanged, or llama-server re-processes all the tool rounds after it.
      const byTurn = new Map<number, Set<string>>();
      for (const req of mock.requests) {
        if (isSummaryCall(req)) continue;
        let idx = -1;
        for (let i = req.messages.length - 1; i >= 0; i--) if (req.messages[i].role === 'user') { idx = i; break; }
        const set = byTurn.get(idx) ?? new Set<string>();
        set.add(String(req.messages[idx]?.content ?? ''));
        byTurn.set(idx, set);
      }
      const multiRound = [...byTurn.values()];
      expect(multiRound.length).toBeGreaterThan(0);
      for (const contents of multiRound) expect(contents.size).toBe(1);
      expect(Math.max(...mock.requests.map((r) => callCount(r, 'update_todo')))).toBeGreaterThanOrEqual(2);
    });
  });

  describe('long goals survive compaction', () => {
    type Internals = {
      messages: Array<{ role: string; content: string; reasoning_content?: string; tool_calls?: unknown[] }>;
      ui: unknown[];
      lastVerification: { command: string; ok: boolean; timedOut: boolean; tail: string; editSeq: number } | null;
      buildRequestMessages(): Array<{ role: string; content: string }>;
      compact(force: boolean, signal: AbortSignal): Promise<boolean>;
      state: { goal: { text: string; phase: string; cycle?: number } | null; todos: Array<{ id: string; title: string; status: string }> };
    };
    const SPEC = `Implementa il motore. ${'Requisito di dettaglio numero tale con vincoli precisi. '.repeat(120)} REQUISITO-FINALE-ZETA: exit 2 su argomenti mancanti.`;
    const stateBlock = (r: Internals) => r.messages.filter((m) => m.role === 'user' && m.content.startsWith('<stato_compito>'));

    it('the full /goal specification sits verbatim in the system prompt (also after a failed summary); the state block only points to it', async () => {
      for (const failSummary of [false, true]) {
        const h = make();
        script = (req) => (isSummaryCall(req) || !req.tools ? SUMMARY : { text: 'ok' });
        const r = h.runner as unknown as Internals;
        r.state.goal = { text: SPEC, phase: 'working', cycle: 3 };
        r.messages = [{ role: 'user', content: SPEC }];
        for (let i = 0; i < 10; i++) {
          r.messages.push({ role: 'assistant', content: `passo ${i}` }, { role: 'user', content: `continua ${i}` });
        }
        if (failSummary) {
          h.serverUrl.value = DEAD_URL;
          h.nCtx.value = 3000; // the fallback drop must remove the original spec message: the goal must not depend on it
        }
        expect(await r.compact(true, new AbortController().signal)).toBe(true);
        const system = r.buildRequestMessages()[0].content;
        expect(system, failSummary ? 'system prompt after failed summary' : 'system prompt').toContain('OBIETTIVO DEL GOAL (verbatim, non perderlo mai):');
        expect(system).toContain('REQUISITO-FINALE-ZETA: exit 2 su argomenti mancanti.');
        expect(system).toContain(SPEC.slice(0, 300));
        const blocks = stateBlock(r);
        expect(blocks).toHaveLength(1);
        expect(blocks[0].content).toContain('Obiettivo: vedi «OBIETTIVO DEL GOAL» nel prompt di sistema (ciclo 3, fase working)');
        expect(blocks[0].content).not.toContain(SPEC.slice(0, 100)); // the goal text is not repeated in the history
        h.serverUrl.value = mock.url;
      }
    });

    it('no goal section and no stale objective once the goal is over', async () => {
      const h = make();
      script = () => SUMMARY;
      const r = h.runner as unknown as Internals;
      r.state.goal = { text: SPEC, phase: 'done' };
      r.messages = [{ role: 'user', content: 'ciao' }];
      for (let i = 0; i < 10; i++) r.messages.push({ role: 'assistant', content: `r${i}` }, { role: 'user', content: `u${i}` });
      await r.compact(true, new AbortController().signal);
      expect(r.buildRequestMessages()[0].content).not.toContain('OBIETTIVO DEL GOAL');
      expect(r.messages.some((m) => m.content.includes('REQUISITO-FINALE-ZETA'))).toBe(false);
      expect(stateBlock(r)[0].content).not.toContain('Obiettivo: vedi');
    });

    it('during an active /goal the compaction state is rebuilt from durable state by the program, without an LLM summary call', async () => {
      for (const phase of ['working', 'done'] as const) {
        const h = make();
        script = (req) => (isSummaryCall(req) || !req.tools ? SUMMARY : { text: 'ok' });
        const r = h.runner as unknown as Internals;
        r.state.goal = { text: SPEC, phase, cycle: 2 };
        r.state.todos = [
          { id: '1', title: 'Parser delle formule', status: 'done' },
          { id: '2', title: 'CLI con exit code', status: 'pending' },
        ];
        // durable state: the UI log and the runner's last real command (NOT the head messages, which are about to be archived)
        const card = (tool: string, args: object, extra: object = {}) => ({ id: `c-${tool}`, kind: 'tool', ts: 1, tool, title: tool, args, status: 'done', output: '', durationMs: 1, mutating: false, filePath: null, ...extra });
        r.ui = [
          { id: 'u1', kind: 'user', ts: 1, text: `/goal ${SPEC}`, mode: 'goal' },
          card('read_file', { path: 'src/parser.js' }),
          { id: 'a1', kind: 'assistant', ts: 2, text: 'Mancano i casi CSV con virgolette.', reasoning: '', streaming: false, thinking: false, tokPerSec: null },
        ];
        r.lastVerification = { command: 'npm test', ok: false, timedOut: false, tail: 'TAP version 13\n# pass 30\n# fail 2', editSeq: 0 };
        const call = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
        r.messages = [
          { role: 'user', content: SPEC },
          { role: 'assistant', content: '', tool_calls: [call('c1', 'read_file', { path: 'src/ALTRO.js' })] },
          { role: 'tool', content: '1: export function parse() {}', tool_call_id: 'c1', name: 'read_file' } as Internals['messages'][number],
          { role: 'assistant', content: 'Nota che il modello ha scritto nel passato.' },
        ];
        for (let i = 0; i < 8; i++) r.messages.push({ role: 'user', content: `continua ${i}` }, { role: 'assistant', content: '' });
        const before = mock.requests.length;
        expect(await r.compact(true, new AbortController().signal)).toBe(true);
        const summaryCalls = mock.requests.slice(before).filter((q) => String(q.messages[0]?.content ?? '').includes('comprime lo stato')).length;
        const block = stateBlock(r)[0]?.content ?? '';
        if (phase === 'done') {
          expect(summaryCalls, 'outside an active /goal the LLM summary is kept').toBe(1);
          expect(block).toContain('Riassunto del modello (non verificato):');
          continue;
        }
        expect(summaryCalls).toBe(0);
        expect(block).not.toContain('Riassunto del modello');
        expect(block).toContain('- [1] done: Parser delle formule');
        expect(block).toContain('- [2] pending: CLI con exit code');
        expect(block).toContain('src/parser.js');
        expect(block).not.toContain('src/ALTRO.js'); // never taken from the archived messages
        expect(block).toContain('Ultima verifica: `npm test` → FAIL');
        expect(block).toContain('# fail 2');
        expect(block).toContain('Tua ultima nota (non verificata): Mancano i casi CSV con virgolette.');
      }
    });

    it('the reasoning kept between tool rounds is capped when the message is stored (KV-friendly)', async () => {
      const h = make();
      const words = ['parser', 'grafo', 'cella', 'ciclo', 'cache', 'token', 'errore', 'riga', 'colonna', 'formula', 'csv', 'valore', 'ramo', 'test'];
      let seed = 7;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) % words.length;
      const LONG = `IPOTESI-INIZIO ${Array.from({ length: 2600 }, (_, i) => `${words[rnd()]}${i % 9 === 0 ? '.' : ''}`).join(' ')} IPOTESI-FINE`;
      script = (req) => {
        if (isSummaryCall(req)) return SUMMARY;
        if (callCount(req, 'update_todo') === 0) return { reasoning: LONG, toolCalls: [{ name: 'update_todo', args: { items: [{ title: 'Creare a.txt', status: 'in_progress' }] } }] };
        return happyPath(req);
      };
      await h.runner.submit('/goal crea a.txt');
      const next = mock.requests.find((q) => q.messages.some((m) => m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content.includes('IPOTESI-INIZIO')));
      expect(next).toBeDefined();
      const kept = next?.messages.find((m) => m.role === 'assistant' && m.reasoning_content?.includes('IPOTESI-INIZIO'))?.reasoning_content ?? '';
      expect(LONG.length).toBeGreaterThan(15_000);
      expect(kept.length).toBeLessThan(2600);
      expect(kept).toContain('IPOTESI-FINE'); // head + tail of the hypothesis survive
      // the UI keeps the full reasoning
      expect(h.messages().some((m) => m.kind === 'assistant' && (m.reasoning ?? '').length >= LONG.length - 10)).toBe(true);
    });
  });

  describe('GOAL_BLOCKED challenge', () => {
    const challenged = (req: ScriptedRequest): boolean =>
      req.messages.some((m) => m.role === 'user' && String(m.content ?? '').includes('VERIFICA DEL BLOCCO'));

    it('the first GOAL_BLOCKED is challenged once: the model proves or drops the block and the goal can still finish', async () => {
      const h = make();
      script = (req) => {
        if (isSummaryCall(req)) return SUMMARY;
        if (!challenged(req)) return { text: `Troppo complesso, mi fermo. ${GOAL_BLOCKED}` };
        return happyPath(req);
      };
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal?.phase).toBe('done');
      expect(h.read('a.txt')).toBe('ciao\n');
      const challengeReq = mock.requests.find((r) => lastUser(r).includes('VERIFICA DEL BLOCCO'));
      expect(challengeReq).toBeDefined();
      expect(lastUser(challengeReq as ScriptedRequest)).toMatch(/Troppo complesso, mi fermo/);
      expect(lastUser(challengeReq as ScriptedRequest)).toMatch(/comando esatto e l’errore esatto/);
      expect(systemTexts(h).some((t) => /richiedo una verifica del blocco/.test(t))).toBe(true);
    });

    it('a second GOAL_BLOCKED after the challenge is accepted: the goal ends blocked with the model reason', async () => {
      const h = make();
      script = (req) => (isSummaryCall(req) ? SUMMARY : { text: `node:sqlite assente: errore ERR_UNKNOWN_BUILTIN_MODULE. ${GOAL_BLOCKED}` });
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal?.phase).toBe('blocked');
      expect(mock.requests.filter((r) => lastUser(r).includes('VERIFICA DEL BLOCCO'))).toHaveLength(1);
      expect(reportText(h)).toMatch(/il modello ha dichiarato il goal bloccato: node:sqlite assente/);
    });

    it('goalAutoRecover=false keeps the legacy behaviour: the first GOAL_BLOCKED ends the goal', async () => {
      const h = make({ goalAutoRecover: false });
      script = (req) => (isSummaryCall(req) ? SUMMARY : { text: `Bloccato. ${GOAL_BLOCKED}` });
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal?.phase).toBe('blocked');
      expect(mock.requests.some((r) => lastUser(r).includes('VERIFICA DEL BLOCCO'))).toBe(false);
    });
  });

  describe('deadline', () => {
    it('--ore N stores the deadline; inside the wrap-up window the closing prompt is sent once, then the goal stops with reason deadline', async () => {
      const h = make({ goalWrapUpMinutes: 30 });
      script = (req) => {
        if (isSummaryCall(req)) return SUMMARY;
        if (lastUser(req).includes('CHIUSURA /GOAL')) return { text: 'Stabilizzato quanto fatto: restano altre voci.' };
        return { text: 'Sto lavorando.' };
      };
      const before = Date.now();
      await h.runner.submit('/goal --ore 0.25 rifattorizza il modulo');

      const goal = h.runner.getState().goal;
      expect(goal?.text).toBe('rifattorizza il modulo'); // options never reach the model
      expect(goal?.deadline).toBeGreaterThanOrEqual(before + 15 * 60_000);
      expect(goal?.deadline).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      expect(goal).toMatchObject({ phase: 'stopped', cycle: 2 });
      const wrapUps = mock.requests.filter((r) => lastUser(r).includes('CHIUSURA /GOAL'));
      expect(wrapUps).toHaveLength(1);
      expect(lastUser(wrapUps[0])).toMatch(/restano circa 1[45] minuti/);
      expect(lastUser(wrapUps[0])).toMatch(/Niente nuove funzionalità/);
      expect(reportText(h)).toMatch(/fermato \(stopped\) — scadenza raggiunta/);
      expect(reportText(h)).toMatch(/Scadenza: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    });

    it('an invalid option is plain objective text: no deadline, nothing stripped', async () => {
      const h = make();
      script = (req) => happyPath(req);
      await h.runner.submit('/goal --ore 99 crea a.txt');
      const goal = h.runner.getState().goal;
      expect(goal?.deadline ?? null).toBeNull();
      expect(goal?.text).toBe('--ore 99 crea a.txt');
    });

    it('options without an objective print the usage and never start', async () => {
      const h = make();
      await h.runner.submit('/goal --ore 2');
      expect(h.events.some((e) => e.type === 'notice' && e.level === 'warn' && /Uso: \/goal/.test(e.text))).toBe(true);
      expect(mock.requests).toHaveLength(0);
    });
  });

  describe('final report', () => {
    it('(iv) is written on done: sections, path in the state and the chat notice', async () => {
      const h = make();
      script = (req) => happyPath(req);
      await h.runner.submit('/goal crea a.txt');

      const goal = h.runner.getState().goal;
      expect(goal?.phase).toBe('done');
      expect(reports(h)).toHaveLength(1);
      expect(goal?.reportPath).toBe(`.cuckcode/reports/${reports(h)[0]}`);
      const md = reportText(h);
      expect(md).toMatch(/^# Report \/goal — \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n/);
      expect(md).toContain('**Obiettivo:** crea a.txt');
      expect(md).toContain('completato (done) — obiettivo completato e verificato');
      expect(md).toContain('- ✓ Creare a.txt');
      expect(md).toContain('a.txt');
      expect(md).toContain('## RIEPILOGO DEL MODELLO\n- Punto uno del riepilogo');
      expect(systemTexts(h).some((t) => t === `Report salvato in ${goal?.reportPath}`)).toBe(true);
    });

    it('a crash-safe live report (IN CORSO) is on disk during the goal and replaced by the final one at the end', async () => {
      // Regression (night of 11/12): the PC went down abruptly at ~06:26 and the report is written only at the end, so a
      // night interrupted by a power loss or a frozen PC would have left the user with no report at all.
      const h = make();
      const seen: string[] = [];
      const midCycle: string[] = [];
      script = (req) => {
        if (callCount(req, 'update_todo') === 1 && callCount(req, 'write_file') === 0) {
          // still inside cycle 1, right after its first tool round: one cycle can last an hour on a long task
          for (const f of reports(h).filter((r) => r.endsWith('-in-corso.md'))) midCycle.push(fs.readFileSync(path.join(h.root, '.cuckcode', 'reports', f), 'utf8'));
        }
        if (lastUser(req).includes('AUDIT OBBLIGATORIO')) {
          const live = reports(h).filter((f) => f.endsWith('-in-corso.md'));
          for (const f of live) seen.push(fs.readFileSync(path.join(h.root, '.cuckcode', 'reports', f), 'utf8'));
        }
        return happyPath(req);
      };
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal?.phase).toBe('done');
      expect(midCycle.length).toBeGreaterThan(0);
      expect(midCycle[0]).toContain('- ◐ Creare a.txt');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(/^# Report \/goal \(IN CORSO\) — aggiornato \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n/);
      expect(seen[0]).toContain('Fase all’ultimo aggiornamento: in corso (working) — ancora al lavoro');
      expect(seen[0]).toContain('rilancia /goal per proseguire');
      expect(seen[0]).toContain('- ✓ Creare a.txt');
      expect(seen[0]).toContain('a.txt');
      const left = reports(h);
      expect(left).toHaveLength(1);
      expect(left[0]).not.toMatch(/in-corso/);
      expect(fs.readdirSync(path.join(h.root, '.cuckcode', 'reports')).some((f) => f.endsWith('.tmp'))).toBe(false);
    });

    it('(iv) is written on blocked too, with the open problems', async () => {
      const h = make({ goalAutoRecover: false });
      script = loopThenHappy;
      await h.runner.submit('/goal crea a.txt');

      expect(h.runner.getState().goal?.phase).toBe('blocked');
      expect(reports(h)).toHaveLength(1);
      const md = reportText(h);
      expect(md).toContain('bloccato (blocked) — Gli stessi tool hanno restituito lo stesso errore');
      expect(md).toContain('## PROBLEMI APERTI');
      expect(md).toContain('Motivo della fine:');
    });

    it('is written when the user stops the goal', async () => {
      const h = make();
      script = (req) => {
        if (isSummaryCall(req)) return SUMMARY;
        h.runner.stop(); // the user presses Stop while the first request is being served
        return { text: 'Sto lavorando.' };
      };
      await h.runner.submit('/goal fai qualcosa');
      expect(h.runner.getState().goal?.phase).toBe('stopped');
      expect(reports(h)).toHaveLength(1);
      expect(reportText(h)).toContain('fermato (stopped) — fermato dall’utente');
    });

    it('a report that cannot be written never fails the goal', async () => {
      const h = make();
      script = (req) => happyPath(req);
      fs.writeFileSync(path.join(h.root, '.cuckcode'), 'un file al posto della cartella'); // mkdir -p fails
      await h.runner.submit('/goal crea a.txt');
      expect(h.runner.getState().goal?.phase).toBe('done');
      expect(systemTexts(h).some((t) => /^Report finale non salvato:/.test(t))).toBe(true);
    });
  });

  describe('git checkpoints', () => {
    let gitOk = true;
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    } catch {
      gitOk = false;
    }
    const repo = (h: Harness): void => {
      git(h.root, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(h.root, 'README.md'), '# demo\n');
      git(h.root, 'add', '-A');
      git(h.root, 'commit', '-q', '-m', 'init');
    };

    it.skipIf(!gitOk)('(v) creates cuck/goal-* and commits a checkpoint when a checklist item goes done', async () => {
      const h = make();
      repo(h);
      script = (req) => happyPath(req);
      await h.runner.submit('/goal crea a.txt');

      const goal = h.runner.getState().goal;
      expect(goal?.phase).toBe('done');
      expect(goal?.checkpointBranch).toMatch(/^cuck\/goal-crea-a-txt-\d{8}-\d{4}$/);
      expect(git(h.root, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(goal?.checkpointBranch); // never switched back
      const log = git(h.root, 'log', '--pretty=%s').trim().split(/\r?\n/);
      expect(log).toEqual(['goal: ✓ Creare a.txt', 'init']);
      expect(git(h.root, 'show', '--name-only', '--pretty=', 'HEAD').trim()).toBe('a.txt');
      expect(git(h.root, 'status', '--porcelain').trim()).toBe(''); // the report is excluded via .git/info/exclude
      expect(fs.readFileSync(path.join(h.root, '.git', 'info', 'exclude'), 'utf8')).toContain('.cuckcode/');
      expect(fs.existsSync(path.join(h.root, '.gitignore'))).toBe(false);
      const md = reportText(h);
      expect(md).toContain(`Branch: \`${goal?.checkpointBranch}\``);
      expect(md).toMatch(/- [0-9a-f]{4,} goal: ✓ Creare a\.txt/);
      expect(md).toMatch(/a\.txt \| 1 \+/); // git diff --stat against the start commit
    });

    it.skipIf(!gitOk)('commits what is left at the end of the goal: "goal: fine (<phase>)"', async () => {
      const h = make({ goalAutoRecover: false });
      repo(h);
      // writes a.txt, never marks the item done, then the turn fails: the leftover work is committed at the end
      script = (req) => {
        if (isSummaryCall(req)) return SUMMARY;
        if (callCount(req, 'update_todo') === 0) return { toolCalls: [{ name: 'update_todo', args: { items: [{ title: 'Creare a.txt', status: 'in_progress' }] } }] };
        if (callCount(req, 'write_file') === 0) return { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'x\n' } }] };
        return { toolCalls: [{ name: 'read_file', args: { path: 'absent.txt' } }] };
      };
      await h.runner.submit('/goal crea a.txt');
      const goal = h.runner.getState().goal;
      expect(goal?.phase).toBe('blocked');
      expect(git(h.root, 'log', '-1', '--pretty=%s').trim()).toBe('goal: fine (blocked)');
      expect(git(h.root, 'status', '--porcelain').trim()).toBe('');
    });

    it.skipIf(!gitOk)('a dirty tree at start disables the checkpoints (reason in the report), the goal still runs', async () => {
      const h = make();
      repo(h);
      fs.writeFileSync(path.join(h.root, 'wip.txt'), 'lavoro dell’utente\n');
      script = (req) => happyPath(req);
      await h.runner.submit('/goal crea a.txt');

      const goal = h.runner.getState().goal;
      expect(goal?.phase).toBe('done');
      expect(goal?.checkpointBranch ?? null).toBeNull();
      expect(git(h.root, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
      expect(git(h.root, 'log', '--pretty=%s').trim()).toBe('init');
      expect(reportText(h)).toContain('Checkpoint disattivati: albero di lavoro non pulito all’avvio.');
      expect(systemTexts(h).some((t) => /Checkpoint git disattivati: albero di lavoro non pulito/.test(t))).toBe(true);
    });

    it('goalCheckpointCommits=false and non-git workspaces never touch git', async () => {
      const h = make({ goalCheckpointCommits: false });
      script = (req) => happyPath(req);
      await h.runner.submit('/goal crea a.txt');
      expect(h.runner.getState().goal).toMatchObject({ phase: 'done', checkpointBranch: null });
      expect(fs.existsSync(path.join(h.root, '.git'))).toBe(false);
      expect(reportText(h)).toContain('Checkpoint disattivati: disattivati nelle impostazioni.');
    });
  });
});
