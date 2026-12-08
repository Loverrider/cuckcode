// Upgrades 7-8: self-review on the real diff before closing + low-noise sampling on mechanical steps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildGoalAuditPrompt, buildSystemPrompt, buildVerificationGatePrompt, GOAL_COMPLETE, VERIFICATION_GATE_MARKER } from '../src/main/agent/prompts';
import { createHarness, startMockLlama, type Harness, type MockLlama } from './helpers/harness';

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
    const audit = buildGoalAuditPrompt('obiettivo X');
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

describe('anti-typo sampling on the wire (mock llama on port 0)', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(() => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    mock.requests.length = 0;
  });

  it('mechanical (non-thinking) steps use the low-noise preset; thinking steps keep Qwen’s preset', async () => {
    const h = createHarness(mock);
    harnesses.push(h);
    h.runner.setThink('auto');
    await h.runner.submit('[[cmd-fail-then-fix]] sistema la build');
    const [first, afterError] = mock.requests;
    expect(first.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(first).toMatchObject({ temperature: 0.45, top_p: 0.85, top_k: 20, min_p: 0.05 });
    expect(first.presence_penalty).toBeUndefined();
    expect(afterError.chat_template_kwargs?.enable_thinking).toBe(true);
    expect(afterError).toMatchObject({ temperature: 0.6, top_p: 0.95, top_k: 20 });
    expect(afterError.min_p).toBeUndefined();
    expect(afterError.presence_penalty).toBeUndefined();
  });
});
