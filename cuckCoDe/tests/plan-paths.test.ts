import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findMissingPlanPaths } from '../src/main/agent/plan-paths';

const ROOT = path.resolve('/proj');
const abs = (rel: string): string => path.resolve(ROOT, rel);
/** Only the listed project files exist. */
const only = (...rels: string[]) => {
  const set = new Set(rels.map(abs));
  return (p: string): boolean => set.has(p);
};

describe('findMissingPlanPaths', () => {
  it('flags missing relative paths and keeps the existing ones out', () => {
    const plan = 'Modifica src/main/app.ts e src/ghost.ts, poi aggiorna package.json.';
    expect(findMissingPlanPaths(plan, ROOT, only('src/main/app.ts', 'package.json'))).toEqual(['src/ghost.ts']);
  });

  it('checks backtick-quoted paths and strips :line[:col] suffixes and surrounding punctuation', () => {
    const plan = 'Vedi `src/a.ts:12` e (src/b.ts:7:3), anche "src/c.tsx". Infine `src/d.ts`.';
    expect(findMissingPlanPaths(plan, ROOT, only('src/a.ts'))).toEqual(['src/b.ts', 'src/c.tsx', 'src/d.ts']);
  });

  it('checks absolute paths as written', () => {
    const present = path.resolve('/elsewhere/lib.ts');
    const missing = path.resolve('/elsewhere/gone.ts');
    const exists = (p: string): boolean => p === present;
    expect(findMissingPlanPaths(`Usa ${present} e ${missing}`, ROOT, exists)).toEqual([missing]);
  });

  it('catches bare names with a code or config extension even without a folder', () => {
    expect(findMissingPlanPaths('Aggiorna tsconfig.json e config.yaml', ROOT, only('tsconfig.json'))).toEqual(['config.yaml']);
  });

  it('ignores URLs, globs, CLI flags, npm scopes, spaces, product names and prose pairs', () => {
    const plan = [
      'Leggi https://example.com/docs/guide.md e www.sito.it/x/y.html.',
      'Esegui `npm run build --prefix app/web` con --config=conf/x.json e src/**/*.ts.',
      'Installa @types/node e @scope/pkg. Usiamo Node.js, Vue.js e and/or input/output.',
      'Comandi come /plan e /approve non sono file. Data 12/12/2026.',
    ].join('\n');
    expect(findMissingPlanPaths(plan, ROOT, () => false)).toEqual([]);
  });

  it('ignores the paths on a line that declares a creation (IT and EN)', () => {
    const plan = [
      'Crea il file src/nuovo.ts',
      'Add file src/new-one.ts for the feature',
      'Nuova pagina src/pages/home.tsx',
      'Modifica src/old.ts',
    ].join('\n');
    expect(findMissingPlanPaths(plan, ROOT, () => false)).toEqual(['src/old.ts']);
  });

  it('deduplicates, keeps the order of appearance and caps the result at 20', () => {
    expect(findMissingPlanPaths('b/x.ts a/y.ts b/x.ts `a/y.ts`', ROOT, () => false)).toEqual(['b/x.ts', 'a/y.ts']);
    const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`).join(' ');
    const out = findMissingPlanPaths(many, ROOT, () => false);
    expect(out).toHaveLength(20);
    expect(out[0]).toBe('src/f0.ts');
    expect(out[19]).toBe('src/f19.ts');
  });

  it('an unreadable path is not reported as missing', () => {
    const boom = (): boolean => {
      throw new Error('EACCES');
    };
    expect(findMissingPlanPaths('Leggi src/a.ts', ROOT, boom)).toEqual([]);
  });

  it('uses the real filesystem by default', () => {
    expect(findMissingPlanPaths('Apri package.json e src/main/definitely-not-here.ts', path.resolve(__dirname, '..'))).toEqual([
      'src/main/definitely-not-here.ts',
    ]);
  });
});
