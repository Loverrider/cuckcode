// Night shift: the Markdown report every /goal writes to disk (pure builder + writer).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGoalReport, formatDuration, progressReportRel, removeGoalProgressReport, writeFileDurable, writeGoalProgressReport, writeGoalReport, type GoalReportData } from '../src/main/agent/goal-report';
import { makeTempDir, removeDir } from './helpers/harness';

const START = new Date(2026, 5, 10, 22, 0, 0).getTime();
const END = new Date(2026, 5, 11, 3, 25, 0).getTime();

function data(over: Partial<GoalReportData> = {}): GoalReportData {
  return {
    goal: 'Implementa il lettore di frame',
    phase: 'done',
    reason: 'obiettivo completato e verificato',
    startedAt: START,
    endedAt: END,
    cycles: 7,
    recoveries: 2,
    todos: [
      { id: 'todo-1', title: 'Lettore reale', status: 'done' },
      { id: 'todo-2', title: 'Pannello di stato', status: 'in_progress' },
      { id: 'todo-3', title: 'Test end-to-end', status: 'pending' },
    ],
    touched: [{ file: 'src/net/adapter.c', added: 40, deleted: 3 }],
    commands: ['npm run build', 'npm test'],
    unresolved: [],
    checkpoint: { branch: 'cuck/goal-x-20260610-2200', commits: ['abc1234 goal: ✓ Lettore reale'], disabledReason: null },
    ...over,
  };
}

const SECTIONS = [
  '## STATO',
  '## CHECKLIST',
  '## FILE MODIFICATI',
  '## COMANDI ESEGUITI',
  '## VERIFICHE',
  '## PROBLEMI APERTI',
  '## CHECKPOINT GIT',
  '## RIEPILOGO DEL MODELLO',
  '## PROSSIMO PASSO',
];

describe('buildGoalReport', () => {
  it('has the exact section structure, in order', () => {
    const md = buildGoalReport(data({ modelSummary: '- fatto A\n- fatto B', verification: 'Auto-audit superato' }));
    expect(md.startsWith('# Report /goal — 2026-06-11 03:25\n')).toBe(true);
    expect(md).toContain('**Obiettivo:** Implementa il lettore di frame');
    let last = -1;
    for (const s of SECTIONS) {
      const i = md.indexOf(`\n${s}\n`);
      expect(i, s).toBeGreaterThan(last);
      last = i;
    }
  });

  it('STATO: phase + reason, duration, cycles, recoveries and deadline only when set', () => {
    const md = buildGoalReport(data());
    expect(md).toContain('completato (done) — obiettivo completato e verificato');
    expect(md).toContain('Durata: 5 h 25 min');
    expect(md).toContain('Cicli: 7');
    expect(md).toContain('Recuperi automatici: 2');
    expect(md).not.toContain('Scadenza:');
    expect(buildGoalReport(data({ deadline: new Date(2026, 5, 11, 3, 0, 0).getTime() }))).toContain('Scadenza: 2026-06-11 03:00');
  });

  it('CHECKLIST: ✓ done / ◐ in_progress / ○ pending', () => {
    const md = buildGoalReport(data());
    expect(md).toContain('1/3 voci completate.');
    expect(md).toContain('- ✓ Lettore reale');
    expect(md).toContain('- ◐ Pannello di stato');
    expect(md).toContain('- ○ Test end-to-end');
  });

  it('FILE MODIFICATI: git diff --stat when available, else the touched map with +/-', () => {
    const withStat = buildGoalReport(data({ diffStat: ' src/a.c | 4 ++--\n 1 file changed' }));
    expect(withStat).toContain('```\n src/a.c | 4 ++--\n 1 file changed\n```');
    expect(withStat).not.toContain('(+40/-3)');
    expect(buildGoalReport(data({ diffStat: null }))).toContain('- src/net/adapter.c (+40/-3)');
    expect(buildGoalReport(data({ touched: [] }))).toContain('Nessun file modificato.');
  });

  it('COMANDI ESEGUITI: the last 15 unique commands', () => {
    const many = Array.from({ length: 20 }, (_, i) => `cmd-${i}`);
    const md = buildGoalReport(data({ commands: [...many, 'cmd-3'] }));
    const section = md.split('## COMANDI ESEGUITI')[1].split('## VERIFICHE')[0];
    expect(section.match(/^- `/gm)).toHaveLength(15);
    expect(section).toContain('`cmd-19`');
    expect(section).toContain('`cmd-3`');
    expect(section).not.toContain('`cmd-0`');
    expect(buildGoalReport(data({ commands: [] }))).toContain('Nessun comando di build/test eseguito con successo.');
  });

  it('the leading `cd <workspace>;` Qwen4 puts before commands is dropped, so the real command is readable and deduplicated', () => {
    const ws = 'C:\\Users\\u\\AppData\\Local\\Temp\\bench\\runs\\sheet';
    const md = buildGoalReport(
      data({
        phase: 'stopped',
        commands: [`cd ${ws}; npm test 2>&1 | Select-Object -Last 40`, `Set-Location "${ws}"; npm test 2>&1 | Select-Object -Last 40`, `cd /d ${ws} && node src/cli.js eval a.csv`],
        unresolved: Array.from({ length: 9 }, (_, i) => `cd ${ws}; npm test → assertion ${i}`),
      }),
    );
    const cmds = md.split('## COMANDI ESEGUITI')[1].split('## VERIFICHE')[0];
    expect(cmds).not.toContain(ws);
    expect(cmds.match(/^- `/gm)).toHaveLength(2);
    expect(cmds).toContain('- `npm test 2>&1 | Select-Object -Last 40`');
    expect(cmds).toContain('- `node src/cli.js eval a.csv`');
    const open = md.split('## PROBLEMI APERTI')[1].split('## CHECKPOINT GIT')[0];
    expect(open).not.toContain(ws);
    expect(open.match(/Errore non risolto:/g)).toHaveLength(6);
    expect(open).toContain('Errore non risolto: npm test → assertion 8'); // the most recent ones are kept
    expect(open).not.toContain('assertion 2');
    expect(open).toContain('… e altri 3 errori più vecchi');
  });

  it('PROBLEMI APERTI: blocked reason, unresolved errors and items not done; none when done and clean', () => {
    const blocked = buildGoalReport(
      data({ phase: 'blocked', reason: 'server Qwen4 non tornato online', unresolved: ['npm test → TS2322 Type string'] }),
    );
    const open = blocked.split('## PROBLEMI APERTI')[1].split('## CHECKPOINT GIT')[0];
    expect(open).toContain('Motivo della fine: server Qwen4 non tornato online');
    expect(open).toContain('Errore non risolto: npm test → TS2322 Type string');
    expect(open).toContain('Voce non completata: Pannello di stato');
    expect(open).toContain('Voce non completata: Test end-to-end');
    const clean = buildGoalReport(data({ todos: [{ id: 'a', title: 'Tutto', status: 'done' }] }));
    expect(clean.split('## PROBLEMI APERTI')[1].split('## CHECKPOINT GIT')[0]).toContain('Nessun problema aperto.');
  });

  it('CHECKPOINT GIT: branch + commits, or the reason they were disabled', () => {
    const on = buildGoalReport(data());
    expect(on).toContain('Branch: `cuck/goal-x-20260610-2200`');
    expect(on).toContain('- abc1234 goal: ✓ Lettore reale');
    const off = buildGoalReport(data({ checkpoint: { branch: null, commits: [], disabledReason: 'albero di lavoro non pulito all’avvio' } }));
    expect(off).toContain('Checkpoint disattivati: albero di lavoro non pulito all’avvio.');
    expect(off).not.toContain('Branch:');
  });

  it('missing optional data is stated, never invented', () => {
    const md = buildGoalReport(data({ todos: [], touched: [], commands: [], checkpoint: { branch: null, commits: [], disabledReason: null } }));
    expect(md).toContain('Nessuna checklist tracciata.');
    expect(md).toContain('Nessun esito di audit disponibile');
    expect(md).toContain('## RIEPILOGO DEL MODELLO\nNon disponibile.');
    expect(md).toContain('Nessun commit di checkpoint creato.');
    for (const s of SECTIONS) expect(md).toContain(s);
  });

  it('PROSSIMO PASSO: one line that depends on the final phase', () => {
    expect(buildGoalReport(data())).toMatch(/## PROSSIMO PASSO\nRivedi il lavoro sul branch `cuck\/goal-x-20260610-2200`/);
    expect(buildGoalReport(data({ phase: 'blocked' }))).toContain('Risolvi il blocco indicato in PROBLEMI APERTI');
    expect(buildGoalReport(data({ phase: 'stopped', reason: 'scadenza raggiunta' }))).toContain('Rilancia /goal per proseguire dalle 2 voci non completate.');
  });
});

describe('formatDuration', () => {
  it('formats minutes and hours', () => {
    expect(formatDuration(0)).toBe('0 min');
    expect(formatDuration(42 * 60_000)).toBe('42 min');
    expect(formatDuration(135 * 60_000)).toBe('2 h 15 min');
  });
});

describe('writeGoalReport', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = makeTempDir('goal-report');
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    while (dirs.length) removeDir(dirs.pop() as string);
  });
  const now = new Date(2026, 5, 11, 3, 25, 0);

  it('writes <root>/.cuckcode/reports/goal-YYYYMMDD-HHMM.md and returns the relative path', async () => {
    const root = tmp();
    const rel = await writeGoalReport(root, '# hello\n', now);
    expect(rel).toBe('.cuckcode/reports/goal-20260611-0325.md');
    expect(fs.readFileSync(path.join(root, rel), 'utf8')).toBe('# hello\n');
    expect(fs.existsSync(path.join(root, '.gitignore'))).toBe(false); // never touches the user's files
  });

  it('never overwrites a report written in the same minute', async () => {
    const root = tmp();
    const a = await writeGoalReport(root, 'A', now);
    const b = await writeGoalReport(root, 'B', now);
    expect(b).toBe('.cuckcode/reports/goal-20260611-0325-2.md');
    expect(fs.readFileSync(path.join(root, a), 'utf8')).toBe('A');
    expect(fs.readFileSync(path.join(root, b), 'utf8')).toBe('B');
  });

  it('adds .cuckcode/ to .git/info/exclude once (and never to .gitignore)', async () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), '# user rules\n*.log', 'utf8');
    await writeGoalReport(root, 'A', now);
    await writeGoalReport(root, 'B', new Date(2026, 5, 11, 3, 26, 0));
    const exclude = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toBe('# user rules\n*.log\n.cuckcode/\n');
    expect(fs.existsSync(path.join(root, '.gitignore'))).toBe(false);
  });

  it('is a no-op for the exclude file outside git checkouts', async () => {
    const root = tmp();
    await writeGoalReport(root, 'A', now);
    expect(fs.existsSync(path.join(root, '.git'))).toBe(false);
  });

  it('live report: goal-<start>-in-corso.md, rewritten in place (no temp files left), then removed', async () => {
    const root = tmp();
    const start = now.getTime();
    expect(progressReportRel(start)).toBe('.cuckcode/reports/goal-20260611-0325-in-corso.md');
    const rel = await writeGoalProgressReport(root, 'ciclo 1', start);
    expect(rel).toBe(progressReportRel(start));
    await writeGoalProgressReport(root, 'ciclo 2', start);
    const dir = path.join(root, '.cuckcode', 'reports');
    expect(fs.readdirSync(dir)).toEqual(['goal-20260611-0325-in-corso.md']);
    expect(fs.readFileSync(path.join(root, rel), 'utf8')).toBe('ciclo 2');
    await removeGoalProgressReport(root, start);
    expect(fs.readdirSync(dir)).toEqual([]);
    await removeGoalProgressReport(root, start); // idempotent
  });

  it('writeFileDurable replaces the whole content and leaves no temp file', async () => {
    const root = tmp();
    const file = path.join(root, 'x.json');
    fs.writeFileSync(file, 'old-content-that-is-longer');
    await writeFileDurable(file, '{"a":1}');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":1}');
    expect(fs.readdirSync(root)).toEqual(['x.json']);
  });

  it('buildGoalReport marks a running goal as IN CORSO, without a "Motivo della fine"', () => {
    const md = buildGoalReport(data({ phase: 'working', reason: 'ancora al lavoro (03:25)' }));
    expect(md.split('\n')[0]).toMatch(/^# Report \/goal \(IN CORSO\) — aggiornato /);
    expect(md).toContain('- Fase all’ultimo aggiornamento: in corso (working) — ancora al lavoro (03:25)');
    expect(md).not.toContain('Motivo della fine');
    expect(md).not.toContain('Fase finale');
  });
});
