// "Goal per ogni compito": a plain work request starts as /goal, questions stay normal answers, "continua" resumes an unfinished goal,
// and a reopened chat rebuilds its last verification from the persisted tool cards.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AUTO_GOAL_NOTICE } from '../src/main/agent/agent-runner';
import type { SystemMessage } from '../src/shared/types';
import { createHarness, startMockLlama, waitFor, type Harness, type MockLlama } from './helpers/harness';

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

function setup(overrides: Parameters<typeof createHarness>[1] = {}): Harness {
  const h = createHarness(mock, overrides);
  harnesses.push(h);
  return h;
}
const systemTexts = (h: Harness): string[] => h.messages().filter((m): m is SystemMessage => m.kind === 'system').map((m) => m.text);
const sysPrompt = (r: MockLlama['requests'][number]): string => String(r.messages[0].content);
const lastUser = (r: MockLlama['requests'][number]): string => String(r.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');
const GOAL_HEADER = 'OBIETTIVO DEL GOAL (verbatim, non perderlo mai)';

describe('autoGoal: a work message starts as /goal', () => {
  it('starts a goal with the message as text, shows the notice, and sends the goal section to the model', async () => {
    const h = setup({ autoGoal: true });
    await h.runner.submit('crea il file [[goal]] goal.txt');
    const goal = h.runner.getState().goal;
    expect(goal).toMatchObject({ text: 'crea il file [[goal]] goal.txt', phase: 'done', deadline: null });
    expect(h.exists('goal.txt')).toBe(true);
    expect(systemTexts(h)).toContain(AUTO_GOAL_NOTICE);
    expect(sysPrompt(mock.requests[0])).toContain(`${GOAL_HEADER}:\ncrea il file [[goal]] goal.txt`);
    // the user sees their own message, not "/goal ..."
    expect(h.messages().find((m) => m.kind === 'user')).toMatchObject({ text: 'crea il file [[goal]] goal.txt' });
  });

  it('a question (or a greeting) is a normal single turn: no goal, no notice, no goal section', async () => {
    const h = setup({ autoGoal: true });
    for (const q of ['come aggiungo un bottone?', 'ciao', 'grazie, perfetto', 'cos\'è un hook?']) await h.runner.submit(q);
    expect(h.runner.getState().goal).toBeNull();
    expect(systemTexts(h)).not.toContain(AUTO_GOAL_NOTICE);
    expect(mock.requests.every((r) => !sysPrompt(r).includes(GOAL_HEADER))).toBe(true);
    expect(mock.requests).toHaveLength(4);
  });

  it('autoGoal false keeps the old single turn even for a work message', async () => {
    const h = setup({ autoGoal: false });
    await h.runner.submit('crea il file [[native-tool]] native.txt');
    expect(h.runner.getState().goal).toBeNull();
    expect(systemTexts(h)).not.toContain(AUTO_GOAL_NOTICE);
    expect(sysPrompt(mock.requests[0])).not.toContain(GOAL_HEADER);
  });

  it('explicit modes are untouched: /ask with a work verb stays a normal answer', async () => {
    const h = setup({ autoGoal: true });
    await h.runner.submit('/ask crea un bottone, come si fa?');
    expect(h.runner.getState().goal).toBeNull();
    expect(systemTexts(h)).not.toContain(AUTO_GOAL_NOTICE);
  });

  it('a message sent while a goal is running does not start another goal', async () => {
    const h = setup({ autoGoal: true, goalMaxCycles: 3 });
    const run = h.runner.submit('/goal [[long-goal]] lavora');
    await waitFor(() => h.runner.getState().running);
    const queued = h.runner.submit('crea un altro file');
    expect(h.runner.getState().queue).toHaveLength(1);
    await Promise.all([run, queued]);
    const goal = h.runner.getState().goal;
    expect(goal?.text).toBe('[[long-goal]] lavora');
    expect(systemTexts(h)).not.toContain(AUTO_GOAL_NOTICE);
    expect(mock.requests.at(-1)!.messages.some((m) => m.role === 'user' && String(m.content).includes('crea un altro file'))).toBe(true);
    expect(sysPrompt(mock.requests.at(-1)!)).not.toContain(GOAL_HEADER); // the queued message ran as a normal turn
  });
});

describe('"continua" after an unfinished goal', () => {
  it('resumes it with the same text and the existing checklist', async () => {
    const h = setup({ autoGoal: true, goalMaxCycles: 1 });
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    const first = h.runner.getState().goal!;
    expect(first.phase).toBe('max_cycles');
    expect(h.runner.getState().todos.map((t) => t.title)).toContain('Creare goal.txt');

    const before = mock.requests.length;
    await h.runner.submit('continua');
    const second = h.runner.getState().goal!;
    expect(second.text).toBe(first.text);
    expect(second.startedAt).toBeGreaterThanOrEqual(first.startedAt);
    expect(second.cycle).toBe(1); // a new goal run
    expect(systemTexts(h)).toContain('Goal ripreso: stesso obiettivo e stessa checklist.');
    const req = mock.requests[before];
    expect(sysPrompt(req)).toContain(`${GOAL_HEADER}:\n[[goal]] crea goal.txt`);
    expect(JSON.stringify(req.messages)).toContain('Creare goal.txt'); // the existing checklist travels with the resumed goal
    expect(lastUser(req)).toContain('Riprendi il goal rimasto incompleto');
    expect(h.messages().filter((m) => m.kind === 'user').at(-1)).toMatchObject({ text: 'continua' });
  });

  it('does not resume a finished goal, nor when autoGoal is off', async () => {
    const done = setup({ autoGoal: true });
    await done.runner.submit('/goal [[goal]] crea goal.txt');
    const finished = done.runner.getState().goal!;
    expect(finished.phase).toBe('done');
    await done.runner.submit('continua');
    expect(done.runner.getState().goal).toEqual(finished);

    const off = setup({ autoGoal: false, goalMaxCycles: 1 });
    await off.runner.submit('/goal [[goal]] crea goal.txt');
    const unfinished = off.runner.getState().goal!;
    await off.runner.submit('continua');
    expect(off.runner.getState().goal).toEqual(unfinished);
  });

  it('with no previous goal "continua" is a normal turn', async () => {
    const h = setup({ autoGoal: true });
    await h.runner.submit('continua');
    expect(h.runner.getState().goal).toBeNull();
  });
});

describe('reopened chat: last verification rebuilt from the tool cards', () => {
  type Internals = { taskStateBlock(): string; workingMemory: { recordEdit(file: string, a: number, d: number): void } };
  async function reopened(): Promise<{ h: Harness; block: () => string }> {
    const h = setup();
    await h.runner.submit('[[write:a.txt]] crea a');
    await h.runner.submit('[[cmd:node -e "process.exit(3)"]] verifica');
    await h.runner.submit('[[write:b.txt]] crea b');
    await (h.runner as unknown as { flushSave(): Promise<void> }).flushSave();
    const [info] = await h.chats.list(h.root);
    const file = await h.chats.load(h.root, info.id);
    await h.runner.openChat(file);
    return { h, block: () => (h.runner as unknown as Internals).taskStateBlock() };
  }

  it('shows the last command and the edits made after it', async () => {
    const { block } = await reopened();
    const b = block();
    expect(b).toContain('Ultima verifica: `node -e "process.exit(3)"` → FAIL');
    expect(b).not.toContain('nessun comando registrato');
    expect(b).toContain('Modifiche dopo l’ultima verifica: sì (b.txt)');
  });

  it('says sconosciuto (never "no") when an edit cannot be ordered against the verification', async () => {
    const { h, block } = await reopened();
    (h.runner as unknown as Internals).workingMemory.recordEdit('fantasma.ts', 1, 0); // an edit without a persisted card
    expect(block()).toContain('Modifiche dopo l’ultima verifica: sconosciuto');
  });
});
