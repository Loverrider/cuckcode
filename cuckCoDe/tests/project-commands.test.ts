// AgentRunner: CUCK.md in the stable base system prompt, /init, /review (diff first), /compact [tema], /status, /report.
// Uses the mock llama server on an ephemeral port (never touches 127.0.0.1:8080).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SUMMARY_REQUEST_TEXT } from '../src/main/agent/context';
import { createHarness, git, startMockLlama, type Harness, type MockLlama } from './helpers/harness';

let mock: MockLlama;
const harnesses: Harness[] = [];

function setup(): Harness {
  const h = createHarness(mock);
  harnesses.push(h);
  return h;
}
const sys = (r: MockLlama['requests'][number]): string => String(r.messages[0].content);
const lastUser = (r: MockLlama['requests'][number]): string => String(r.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');
const systemTexts = (h: Harness): string[] => h.messages().flatMap((m) => (m.kind === 'system' ? [m.text] : []));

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

describe('project memory in the base system prompt', () => {
  it('is injected, byte-stable across turns while the file is unchanged, and rebuilt after an edit', async () => {
    const h = setup();
    fs.writeFileSync(path.join(h.root, 'CUCK.md'), '## Comandi\n- `npm test` ✓\n');
    await h.runner.submit('prima domanda');
    await h.runner.submit('seconda domanda');
    expect(sys(mock.requests[0])).toContain('<project_memory file="CUCK.md">');
    expect(sys(mock.requests[0])).toContain('- `npm test` ✓');
    expect(sys(mock.requests[1])).toBe(sys(mock.requests[0]));

    fs.writeFileSync(path.join(h.root, 'CUCK.md'), '## Comandi\n- `npm run build` ✓ (aggiornato)\n');
    await h.runner.submit('terza domanda');
    expect(sys(mock.requests[2])).not.toBe(sys(mock.requests[0]));
    expect(sys(mock.requests[2])).toContain('npm run build');
    expect(sys(mock.requests[2])).not.toContain('`npm test`');
  });

  it('falls back to AGENTS.md and is absent without any memory file', async () => {
    const h = setup();
    await h.runner.submit('niente memoria');
    expect(sys(mock.requests[0])).not.toContain('project_memory');
    fs.writeFileSync(path.join(h.root, 'AGENTS.md'), 'usa pnpm');
    await h.runner.submit('ora sì');
    expect(sys(mock.requests[1])).toContain('<project_memory file="AGENTS.md">\nusa pnpm\n</project_memory>');
  });
});

describe('/init', () => {
  it('runs a one-shot code turn with the creation prompt (full tools, UI shows /init)', async () => {
    const h = setup();
    await h.runner.submit('/init');
    const req = mock.requests[0];
    expect(lastUser(req)).toContain('crea `CUCK.md`');
    expect(lastUser(req)).toContain('## Da non toccare');
    expect(req.tools?.map((t) => t.function.name)).toContain('write_file');
    expect(sys(req)).toContain('MODALITÀ');
    expect(h.runner.getState()).toMatchObject({ mode: 'code', activeCommand: null });
    const user = h.messages().find((m) => m.kind === 'user');
    expect(user && user.kind === 'user' && user.text).toBe('/init');
  });

  it('updates an existing CUCK.md and hands the current text (with user notes) to the model', async () => {
    const h = setup();
    fs.writeFileSync(path.join(h.root, 'CUCK.md'), '## Comandi\n- npm test\n\n## Note\nnota scritta dall’utente\n');
    await h.runner.submit('/init');
    const text = lastUser(mock.requests[0]);
    expect(text).toContain('aggiorna `CUCK.md`');
    expect(text).toContain('nota scritta dall’utente');
    expect(text).toContain('conserva INTEGRALMENTE');
  });

  it('warns without a workspace and makes no request', async () => {
    const h = setup();
    h.rootRef.value = null;
    await h.runner.submit('/init');
    expect(mock.requests).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'notice' && e.level === 'warn' && /cartella di progetto/.test(e.text))).toBe(true);
  });
});

describe('/review', () => {
  it('without args in a git repo asks for the uncommitted diff first, read-only, with the verdict format', async () => {
    const h = setup();
    git(h.root, 'init', '-q');
    await h.runner.submit('/review');
    const req = mock.requests[0];
    expect(lastUser(req)).toContain('git_diff');
    expect(lastUser(req)).toContain('git show --stat HEAD');
    expect(sys(req)).toContain('Verdetto: OK | DA CORREGGERE');
    expect(sys(req)).toContain('CRITICO | ALTO | MEDIO | BASSO');
    expect(req.tools?.map((t) => t.function.name)).not.toContain('write_file');
    expect(h.runner.getState()).toMatchObject({ mode: 'code', activeCommand: null });
  });

  it('without args outside git reviews the main files; with args it reviews exactly that target', async () => {
    const h = setup();
    await h.runner.submit('/review');
    expect(lastUser(mock.requests[0])).not.toContain('git_diff');
    expect(lastUser(mock.requests[0])).toContain('non è un repo git');

    git(h.root, 'init', '-q');
    await h.runner.submit('/review src/auth.ts');
    expect(lastUser(mock.requests[1])).toBe('src/auth.ts');
  });
});

describe('/compact [tema]', () => {
  async function withHistory(): Promise<Harness> {
    const h = setup();
    h.runner.setAutoApprove(true);
    await h.runner.submit('[[native-tool]] crea native.txt');
    await h.runner.submit('prima domanda');
    await h.runner.submit('seconda domanda');
    return h;
  }

  it('puts the focus in the summary request', async () => {
    const h = await withHistory();
    const before = mock.requests.length;
    await h.runner.submit('/compact sicurezza del login');
    const req = mock.requests[before];
    expect(req.tools).toBeUndefined();
    expect(lastUser(req)).toBe(`${SUMMARY_REQUEST_TEXT}\nConcentrati soprattutto su: sicurezza del login`);
    expect(h.runner.getState().context.compactions).toBe(1);
  });

  it('without a focus the summary request is exactly today’s', async () => {
    const h = await withHistory();
    const before = mock.requests.length;
    await h.runner.submit('/compact');
    expect(lastUser(mock.requests[before])).toBe(SUMMARY_REQUEST_TEXT);
  });
});

describe('/status', () => {
  it('shows a local snapshot as an info system message without any LLM request', async () => {
    const h = setup();
    await h.runner.submit('/status');
    expect(mock.requests).toHaveLength(0);
    const text = systemTexts(h).at(-1) ?? '';
    expect(text).toContain('Stato cuckCoDe');
    expect(text).toContain('qwen4-mock');
    expect(text).toMatch(/quant \S+ · ragionamento \S+/);
    expect(text).toMatch(/Contesto: \d+ \/ 16384 token \(\d+%\) · compattazioni: 0/);
    expect(text).toContain('Velocità: n/d');
    expect(text).toContain('Modalità: code');
    expect(text).toContain('Checklist: 0/0');
    expect(text).toContain('Memoria di progetto: nessuna');
    expect(text).not.toContain('Goal:');
    const msg = h.messages().at(-1);
    expect(msg).toMatchObject({ kind: 'system', level: 'info' });
  });

  it('lists the project memory file when present', async () => {
    const h = setup();
    fs.writeFileSync(path.join(h.root, 'CLAUDE.md'), 'regole del progetto');
    await h.runner.submit('/status');
    expect(mock.requests).toHaveLength(0);
    expect(systemTexts(h).at(-1)).toContain('Memoria di progetto: CLAUDE.md (19 caratteri)');
  });

  it('is a plain info after a real turn (tok/s and context are reported)', async () => {
    const h = setup();
    await h.runner.submit('ciao');
    const before = mock.requests.length;
    await h.runner.submit('/status');
    expect(mock.requests.length).toBe(before);
    expect(systemTexts(h).at(-1)).toMatch(/Contesto: [1-9]\d* \//);
  });
});

describe('/report', () => {
  const reports = (h: Harness): string => path.join(h.root, '.cuckcode', 'reports');

  it('says so when there is no /goal report, without any LLM request', async () => {
    const h = setup();
    await h.runner.submit('/report');
    expect(mock.requests).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'notice' && e.level === 'info' && e.text === 'Nessun report /goal in questo progetto.')).toBe(true);
    expect(systemTexts(h)).toHaveLength(0);
  });

  it('shows the newest goal-*.md report and ignores other files', async () => {
    const h = setup();
    fs.mkdirSync(reports(h), { recursive: true });
    const old = path.join(reports(h), 'goal-20260101-0100.md');
    const recent = path.join(reports(h), 'goal-20260102-0200.md');
    fs.writeFileSync(old, '# Report vecchio');
    fs.writeFileSync(recent, '# Report recente\nTutto fatto');
    fs.writeFileSync(path.join(reports(h), 'note.md'), '# Altro file');
    fs.utimesSync(old, new Date('2026-01-01T01:00:00Z'), new Date('2026-01-01T01:00:00Z'));
    fs.utimesSync(recent, new Date('2026-01-02T02:00:00Z'), new Date('2026-01-02T02:00:00Z'));
    await h.runner.submit('/report');
    expect(mock.requests).toHaveLength(0);
    const texts = systemTexts(h);
    expect(texts[0]).toBe('Report /goal: .cuckcode/reports/goal-20260102-0200.md');
    expect(texts[1]).toBe('# Report recente\nTutto fatto');
    expect(texts.join('\n')).not.toContain('Report vecchio');
  });
});
