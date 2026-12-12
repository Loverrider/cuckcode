// Upgrades 7-8: self-review on the real diff before closing + low-noise sampling on mechanical steps
// + soft per-phase reasoning budget on thinking steps, and ZERO logit penalties (no DRY / presence / repeat) anywhere.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resetReasoningSupport, streamChat } from '../src/main/agent/llm-client';
import {
  buildGoalAuditPrompt,
  buildGoalContinuePrompt,
  buildGoalStartPrompt,
  buildSystemPrompt,
  buildVerificationGatePrompt,
  GOAL_BLOCKED,
  GOAL_COMPLETE,
  VERIFICATION_GATE_MARKER,
} from '../src/main/agent/prompts';
import { clampReasoningBudget, DEEP_REASONING_BUDGET, DEFAULT_REASONING_BUDGET_MESSAGE } from '../src/main/agent/sampling';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

type WireSamplingReq = MockLlama['requests'][number] & {
  repeat_penalty?: number;
  dry_multiplier?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  dry_penalty_last_n?: number;
  reasoning_budget_tokens?: number;
  thinking_budget_tokens?: number;
  reasoning_budget_message?: string;
};

const BANNED_WIRE_KEY = /^(?:dry_|presence_penalty$|repeat_penalty$|frequency_penalty$|repeat_last_n$)/;
const bannedKeys = (r: object): string[] => Object.keys(r).filter((k) => BANNED_WIRE_KEY.test(k));

describe('self-review prompts', () => {
  it('the verification gate asks for a diff self-review and surgical edits, keeping the existing rules', () => {
    const gate = buildVerificationGatePrompt(['src/app.ts'], false);
    expect(gate).toContain(VERIFICATION_GATE_MARKER);
    expect(gate).toContain('SELF-REVIEW DELLE MODIFICHE');
    expect(gate).toContain('`git_diff`');
    expect(gate).toMatch(/read_file` mirato/);
    expect(gate).toMatch(/nomi di variabili\/import storpiati/);
    expect(gate).toMatch(/mai riscrivere un file lungo con `write_file`/);
    expect(gate).toMatch(/NON alzare `timeout_sec`/i);
  });

  it('the /goal audit includes the diff self-review before GOAL_COMPLETE', () => {
    const audit = buildGoalAuditPrompt();
    const review = audit.indexOf('Self-review del diff reale');
    expect(review).toBeGreaterThan(0);
    expect(audit.indexOf(GOAL_COMPLETE)).toBeGreaterThan(review);
    expect(audit).toContain('`git_diff`');
    expect(audit).toMatch(/edit_file` chirurgici/);
  });

  it('the system protocol prefers surgical edit_file and a final diff self-review (all modes)', () => {
    for (const mode of ['code', 'goal', 'debug', 'no-question'] as const) {
      const p = buildSystemPrompt({ mode, workspace: 'C:\\ws' });
      expect(p).toContain('Preferisci sempre `edit_file` chirurgici');
      expect(p).toContain('self-review del diff');
      expect(p).toContain('TESTING OBBLIGATORIO END-TO-END');
    }
  });
});

describe('anti-mockup / anti-scope-reduction prompts (compact, IQ2_S friendly)', () => {
  it('the system prompt forbids scope cuts and excuses, mockups/empty shells, and demands research-before-code and core before GUI', () => {
    for (const mode of ['code', 'goal', 'no-question', 'debug', 'boost'] as const) {
      const p = buildSystemPrompt({ mode, workspace: 'C:\\ws' });
      expect(p).toContain('DIVIETO ASSOLUTO DI SEMPLIFICAZIONI, RIDUZIONE SCOPE O SCUSE');
      expect(p).toMatch(/tagliare in anticipo requisiti o moduli richiesti per «sicurezza», «stabilità» o «complessità»/);
      expect(p).toMatch(/NON sostituirlo con un mockup/);
      expect(p).toContain(GOAL_BLOCKED);
      expect(p).toContain('RESEARCH-BEFORE-CODE');
      expect(p).toMatch(/kernel\/OS\/driver\/IOCTL\/protocolli\/SDK/);
      expect(p).toMatch(/Vietato ripiegare sull’API più semplice/);
      expect(p).toContain('VERTICAL SLICE — CORE REALE PRIMA DELLA GUI');
      expect(p).toMatch(/UI\/wrapper solo per ultimi, sopra funzionalità reali già operative/);
      expect(p).toContain('ZERO STUB E ZERO MOCKUP / GUSCI VUOTI');
      expect(p).toMatch(/corpi no-op/);
      expect(p).toMatch(/dati fittizi locali per la UI spacciati per implementazione reale/);
      // rules 1–5 and their checked phrases are untouched, the rules stay in order
      expect(p).toContain('Observe → Hypothesize → Inspect → Fix → Fast Verify');
      const order = ['5. TESTING OBBLIGATORIO END-TO-END', '6. DIVIETO ASSOLUTO', '7. RESEARCH-BEFORE-CODE', '8. VERTICAL SLICE', '9. ZERO STUB'].map((t) => p.indexOf(t));
      expect(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]))).toBe(true);
    }
  });

  it('the system prompt stays compact (no bloat): base prompt under 7600 chars in every mode', () => {
    for (const mode of ['code', 'goal', 'no-question', 'plan', 'ask', 'review', 'debug', 'grill', 'boost'] as const) {
      expect(buildSystemPrompt({ mode, workspace: 'C:\\ws' }).length).toBeLessThan(7600);
    }
  });

  it('/goal start imposes the 4-step sequence: 1-to-1 requirement map, research, vertical slice, GOAL_BLOCKED instead of mockups', () => {
    const p = buildGoalStartPrompt();
    // the goal text lives in the system prompt (OBIETTIVO DEL GOAL): the start prompt only points to it
    expect(p).toContain('OBIETTIVO /GOAL: L’obiettivo integrale è nella sezione «OBIETTIVO DEL GOAL» del prompt di sistema');
    const steps = ['1. MAPPA REQUISITI 1-A-1', '2. RICERCA TECNICA PRIMA DEL CODICE', '3. VERTICAL SLICE (CORE PRIMA DELLA GUI)', '4. ZERO SCORCIATOIE / ZERO MOCKUP'].map((t) => p.indexOf(t));
    expect(steps.every((i, k) => i > 0 && (k === 0 || i > steps[k - 1]))).toBe(true);
    expect(p).toMatch(/una voce `update_todo` per OGNI modulo\/funzione richiesta \(niente accorpamenti o tagli\)/);
    expect(p).toMatch(/`web_search`\/`web_fetch`/);
    expect(p).toMatch(/mai GUI su backend finto o vuoto/);
    expect(p).toContain(`termina con \`${GOAL_BLOCKED}\``);
    expect(p).toMatch(/mai dati fittizi né `<!-- GOAL_COMPLETE -->`/);
    expect(p.length).toBeLessThan(900);
  });

  it('/goal continue works on the next in_progress/pending item and completes only when every item has a real verified effect', () => {
    const p = buildGoalContinuePrompt([
      { id: '1', title: 'modulo di rete', status: 'done' },
      { id: '2', title: 'pannello di stato', status: 'pending' },
    ]);
    expect(p.startsWith('Continua autonomamente verso il completamento')).toBe(true);
    expect(p).toContain('- [pending] pannello di stato');
    expect(p).toMatch(/prossima voce `in_progress`\/`pending` con implementazione reale \(niente mockup o scorciatoie\)/);
    expect(p).toContain(`Termina con \`${GOAL_COMPLETE}\` solo quando OGNI voce ha un effetto reale verificato`);
  });

  it('/goal self-audit checks every requirement 1-to-1 with file:line, end-to-end wiring and a real effect, GOAL_BLOCKED over false completion', () => {
    const audit = buildGoalAuditPrompt();
    expect(audit.startsWith('AUDIT OBBLIGATORIO DI COMPLETAMENTO /GOAL:')).toBe(true);
    expect(audit).toMatch(/Verifica 1-a-1 OGNI requisito dell’obiettivo con `file:riga` reali/);
    expect(audit).toMatch(/ridotto per «sicurezza\/stabilità» o sostituito da un mockup\/simulatore/);
    expect(audit).toMatch(/wiring end-to-end \(entrypoint\/UI → logica → API\/buffer\/stato reale\)/);
    expect(audit).toMatch(/effetto osservabile/);
    expect(audit).toMatch(/compilare o aprire una GUI non basta/);
    expect(audit).toContain(`termina con \`${GOAL_BLOCKED}\``);
    // GOAL_BLOCKED (honest stop) comes before the only GOAL_COMPLETE, which stays the last step
    expect(audit.indexOf(GOAL_BLOCKED)).toBeLessThan(audit.indexOf(GOAL_COMPLETE));
    expect(audit.indexOf(GOAL_COMPLETE)).toBe(audit.lastIndexOf(GOAL_COMPLETE));
  });

  it('/goal self-audit asks for one combined-input test of every invariant the goal states, run for real', () => {
    // Regression (bench "ini", build v10, 11/12): the spec said "parse(stringify(x)) deepEqual x"; the model's own tests only
    // covered simple shapes, so a section's plain keys written after its sub-sections (wrong nesting) passed the audit.
    const audit = buildGoalAuditPrompt();
    expect(audit).toContain('3. Casi combinati');
    expect(audit).toMatch(/regola che deve valere SEMPRE/);
    expect(audit).toMatch(/UN input che li combina TUTTI insieme/);
    expect(audit).toMatch(/ed eseguilo davvero/);
    const order = ['1. Verifica 1-a-1', '2. Verifica il wiring', '3. Casi combinati', '4. Self-review', '5. Se trovi', '6. Solo se TUTTO'].map((p) => audit.indexOf(p));
    expect(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]))).toBe(true);
  });

  it('the verification gate tests the real effect and looks for mockups / no-op bodies, not only `// ...`', () => {
    const gate = buildVerificationGatePrompt(['src/core/service.c'], false);
    expect(gate).toMatch(/eserciti l’effetto reale della logica modificata \(non solo compilazione o UI fittizia\)/);
    expect(gate).toMatch(/segnaposto tipo `\/\/ \.\.\.`, corpi no-op o mockup/);
  });
});

describe('anti-typo & DRY sampling on the wire (mock llama on port 0)', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
  const scripted: ScriptedMock[] = [];
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(async () => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    while (scripted.length) await scripted.pop()?.close();
    mock.requests.length = 0;
    resetReasoningSupport();
  });

  it('mechanical (non-thinking) steps use temp 0.7 (official non-thinking preset); thinking steps add the deep soft budget; no logit penalty on any request', async () => {
    const h = createHarness(mock);
    harnesses.push(h);
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    const [first, afterError] = mock.requests as WireSamplingReq[];
    expect(first.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(first).toMatchObject({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 });
    expect(first.reasoning_budget_tokens).toBeUndefined();
    expect(first.reasoning_budget_message).toBeUndefined();

    expect(afterError.chat_template_kwargs?.enable_thinking).toBe(true);
    expect(afterError).toMatchObject({
      temperature: 1.0,
      top_p: 0.95,
      top_k: 20,
      reasoning_budget_message: DEFAULT_REASONING_BUDGET_MESSAGE,
    });
    // after a failure: deep step (clamped to leave answer headroom in the mock's 16k context)
    expect(afterError.reasoning_budget_tokens).toBe(clampReasoningBudget(afterError.max_tokens as number, DEEP_REASONING_BUDGET));
    expect(afterError.min_p).toBe(0);
    for (const r of mock.requests) expect(bannedKeys(r)).toEqual([]);
  });

  it('retries once without reasoning_budget_* when a server rejects it and remembers that server', async () => {
    const m = await startScriptedMock((req) => {
      const r = req as WireSamplingReq;
      if (r.reasoning_budget_tokens !== undefined) {
        return { status: 400, errorBody: '{"error":"unknown parameter reasoning_budget_tokens"}' };
      }
      return { text: 'ok' };
    });
    scripted.push(m);
    const msgs = [{ role: 'user' as const, content: 'ciao' }];
    const r1 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r1.content).toBe('ok');
    expect(m.requests).toHaveLength(2);
    const firstTry = m.requests[0] as WireSamplingReq;
    expect(firstTry.thinking_budget_tokens).toBe(firstTry.reasoning_budget_tokens); // both spellings, same value
    const retry = m.requests[1] as WireSamplingReq;
    expect(retry.reasoning_budget_tokens).toBeUndefined();
    expect(retry.thinking_budget_tokens).toBeUndefined();
    expect(retry.reasoning_budget_message).toBeUndefined();
    expect(retry.temperature).toBe(1.0); // the rest of the preset is kept intact

    const r2 = await streamChat({ baseUrl: m.url, messages: msgs, thinking: true, nCtx: 65536, promptTokens: 200 });
    expect(r2.content).toBe('ok');
    expect(m.requests).toHaveLength(3); // no wasted retry on cached server
    expect((m.requests[2] as WireSamplingReq).reasoning_budget_tokens).toBeUndefined();
  });

  it('never puts DRY or presence/repeat penalties on the wire, thinking or not (no reject/retry round-trip needed)', async () => {
    const m = await startScriptedMock((req) => {
      if (bannedKeys(req as object).length > 0) return { status: 422, errorBody: '{"error":"logit penalty field is not allowed"}' };
      return { text: 'ok' };
    });
    scripted.push(m);
    const msgs = [{ role: 'user' as const, content: 'ciao' }];
    for (const thinking of [true, false]) {
      const r = await streamChat({ baseUrl: m.url, messages: msgs, thinking, nCtx: 65536, promptTokens: 200 });
      expect(r.content).toBe('ok');
    }
    expect(m.requests).toHaveLength(2); // one request each, never a retry
    expect((m.requests[0] as WireSamplingReq).reasoning_budget_tokens).toBe(DEEP_REASONING_BUDGET);
    expect((m.requests[0] as WireSamplingReq).thinking_budget_tokens).toBe(DEEP_REASONING_BUDGET);
    expect((m.requests[1] as WireSamplingReq).reasoning_budget_tokens).toBeUndefined();
    expect((m.requests[1] as WireSamplingReq).temperature).toBe(0.7);
  });
});
