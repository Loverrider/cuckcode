import { afterAll, describe, expect, it } from 'vitest';
import { FailureTracker, errorSignature, formatErrorMatch, jaccard, lookupError, normalizeErrorLine } from '../src/main/vault/error-memory';
import { VaultIndex } from '../src/main/vault/indexer';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';

const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));

const OUT_A = [
  '> app@1.0.0 build',
  "src/components/Button.tsx(42,13): error TS2322: Type 'string' is not assignable to type 'number'.",
  'Found 1 error in src/components/Button.tsx:42',
].join('\n');
const OUT_B = [
  '> app@1.0.0 build',
  "C:\\work\\other\\lib\\Card.tsx(7,2): error TS2322: Type 'boolean' is not assignable to type 'number'.",
  'Found 1 error in C:\\work\\other\\lib\\Card.tsx:7',
].join('\n');

describe('errorSignature', () => {
  it('is stable across paths, line numbers and quoted literals; key identical', () => {
    const a = errorSignature(OUT_A)!;
    const b = errorSignature(OUT_B)!;
    expect(a.key).toBe(b.key);
    expect(a.text).toBe(b.text);
    expect(a.key).toMatch(/^[0-9a-f]{12}$/);
    expect(a.text).toContain('ts2322');
    expect(a.text).not.toContain('button');
    expect(a.tokens).toContain('ts2322');
  });

  it('takes at most 3 error-like lines and returns null for clean output', () => {
    const many = Array.from({ length: 8 }, (_, i) => `error: cosa ${i}`).join('\n');
    expect(errorSignature(many)!.text.split(' | ')).toHaveLength(3);
    expect(errorSignature('all good\nbuild ok')).toBeNull();
    expect(errorSignature('')).toBeNull();
  });

  it('normalizes ANSI, hex, versions and Windows/posix paths', () => {
    const n = normalizeErrorLine('\u001b[31merror\u001b[0m at C:\\a\\b\\c.ts:10:5 0xdeadbeef');
    expect(n).not.toContain('\u001b');
    expect(n).toMatch(/^error at <path>.*<hex>$/);
    expect(n).not.toMatch(/deadbeef|\\a\\b|10/);
    expect(normalizeErrorLine("Cannot find module './x/y' in /home/u/p/index.js")).toBe('Cannot find module <s> in <path>');
  });

  it('different errors give different keys', () => {
    expect(errorSignature('error TS2304: Cannot find name foo')!.key).not.toBe(errorSignature('error TS2322: Type mismatch')!.key);
  });
});

describe('jaccard', () => {
  it('basic cases', () => {
    expect(jaccard(['a', 'b'], ['a', 'b'])).toBe(1);
    expect(jaccard(['a', 'b'], ['c'])).toBe(0);
    expect(jaccard([], ['a'])).toBe(0);
    expect(jaccard(['a', 'b', 'c'], ['b', 'c', 'd'])).toBeCloseTo(0.5);
  });
});

async function indexWith(files: Record<string, string>) {
  const fx = createFixtureVault(files);
  fixtures.push(fx);
  return VaultIndex.build(fx.root);
}

const fixCard = (extra: string, sig: string) =>
  [
    '---',
    'type: fix',
    'title: "Fix TS2322"',
    `error_signature: ${JSON.stringify(sig)}`,
    extra,
    'root_cause: "annotazione di tipo errata"',
    'verified_fix: "cambiato il tipo in number"',
    '---',
    '# Fix TS2322',
    'Dettagli.',
  ].join('\n');

describe('lookupError', () => {
  const sig = errorSignature(OUT_A)!;

  it('exact key match in _cuckCoDe/Fixes wins', async () => {
    const idx = await indexWith({ '_cuckCoDe/Fixes/2026-01-01-ts2322.md': fixCard(`error_key: ${sig.key}`, 'qualcosa di diverso') });
    const m = lookupError(idx, errorSignature(OUT_B)!)!;
    expect(m).toMatchObject({ kind: 'key', path: '_cuckCoDe/Fixes/2026-01-01-ts2322.md', rootCause: 'annotazione di tipo errata', verifiedFix: 'cambiato il tipo in number' });
  });

  it('Jaccard >= 0.45 on the stored signature matches a similar (not identical) error', async () => {
    const idx = await indexWith({ '_cuckCoDe/Fixes/f.md': fixCard('error_key: aaaaaaaaaaaa', sig.text) });
    const similar = errorSignature("x.ts(1,1): error TS2322: Type 'string' is not assignable to type 'boolean'.\nFound 1 error")!;
    const m = lookupError(idx, similar)!;
    expect(m.kind).toBe('jaccard');
    expect(m.score).toBeGreaterThanOrEqual(0.45);
    expect(lookupError(idx, errorSignature('ENOENT: no such file or directory, open <path>')!)).toBeNull();
  });

  it('excluded notes are skipped', async () => {
    const idx = await indexWith({ '_cuckCoDe/Fixes/f.md': fixCard(`error_key: ${sig.key}`, sig.text) });
    expect(lookupError(idx, sig, new Set(['_cuckCoDe/Fixes/f.md']))).toBeNull();
  });

  it('BM25 over the vault needs >= 60% token coverage; lower coverage is rejected', async () => {
    const idx = await indexWith({
      'Programmazione/Tipi.md': '# Tipi\n## Errore\nTS2322 Type string is not assignable to type number: correggere la annotazione.\n',
    });
    const m = lookupError(idx, errorSignature("error TS2322: Type 'x' is not assignable to type 'y'")!)!;
    expect(m).toMatchObject({ kind: 'bm25', path: 'Programmazione/Tipi.md', heading: 'Errore' });
    expect(m.excerpt).toContain('TS2322');
    const unrelated = errorSignature('error TS2322: pippo pluto paperino topolino minnie qui quo qua')!;
    expect(lookupError(idx, unrelated)).toBeNull();
  });

  it('never matches Sessions archives through BM25', async () => {
    const idx = await indexWith({ '_cuckCoDe/Sessions/2026-01-01-x.md': '# Sessione\nerror TS2322 Type string is not assignable to type number\n' });
    expect(lookupError(idx, sig)).toBeNull();
  });
});

describe('formatErrorMatch', () => {
  const base = { path: '_cuckCoDe/Fixes/f.md', title: 'f', heading: null, kind: 'key' as const, score: 1, rootCause: 'causa', verifiedFix: 'soluzione', excerpt: '' };
  it('cites the card, cause and fix; capped at ~1400 chars', () => {
    const t = formatErrorMatch(base);
    expect(t.startsWith('[Memoria errori del vault]')).toBe(true);
    expect(t).toContain('_cuckCoDe/Fixes/f.md');
    expect(t).toContain('causa radice causa');
    expect(formatErrorMatch({ ...base, rootCause: 'x'.repeat(5000) }).length).toBeLessThanOrEqual(1400);
    expect(formatErrorMatch({ ...base, rootCause: '', verifiedFix: '', heading: 'Sez', excerpt: 'estratto' })).toContain('_cuckCoDe/Fixes/f.md#Sez: estratto');
  });
});

describe('FailureTracker (failed -> fixed)', () => {
  it('emits a FixedEvent only when the same command succeeds after at least one edit', () => {
    const t = new FailureTracker();
    expect(t.recordFailure('npm run build', OUT_A)).not.toBeNull();
    expect(t.recordSuccess('npm run build', 'ok')).toBeNull(); // no edit in between: flaky, not a fix
    expect(t.unresolved()).toHaveLength(1);
    t.recordEdit('src/Button.tsx', 1, 1);
    const ev = t.recordSuccess('  NPM  run   build ', 'build ok')!;
    expect(ev.command).toBe('npm run build');
    expect(ev.edits).toEqual([{ file: 'src/Button.tsx', added: 1, deleted: 1 }]);
    expect(ev.failureOutput).toContain('TS2322');
    expect(ev.successOutput).toBe('build ok');
    expect(t.unresolved()).toHaveLength(0);
    expect(t.recordSuccess('npm run build', 'ok')).toBeNull(); // already consumed
  });

  it('the same command re-run with a leading cd or a different output filter is still the same command', () => {
    const ws = 'C:\\Users\\u\\Temp\\runs\\sheet';
    const t = new FailureTracker();
    t.recordFailure(`cd ${ws}; npm test 2>&1 | Select-Object -Last 40`, 'AssertionError [ERR_ASSERTION]: expected 3 got 2');
    t.recordFailure(`Set-Location "${ws}"; npm test > testout.txt 2>&1; $LASTEXITCODE`, 'error: boom');
    expect(t.unresolved()).toHaveLength(1); // one form: "npm test"
    t.recordEdit('src/evaluator.js', 4, 1);
    expect(t.recordSuccess(`cd ${ws}; npm test 2>&1 | Select-String -Pattern "# (pass|fail)"`, '# pass 38')).not.toBeNull();
    expect(t.unresolved()).toEqual([]);
    // real arguments are not dropped: a different test file stays a different command
    t.recordFailure('node --test test/a.test.js', 'error: a');
    t.recordFailure('node --test test/b.test.js', 'error: b');
    expect(t.unresolved()).toHaveLength(2);
  });

  it('edits made before the failure do not count; non-error output is not tracked; reset clears', () => {
    const t = new FailureTracker();
    t.recordEdit('a.ts');
    expect(t.recordFailure('npm test', 'all green but exit 1')).toBeNull();
    t.recordFailure('npm test', 'error: boom');
    expect(t.recordSuccess('npm test', 'ok')).toBeNull();
    t.reset();
    expect(t.unresolved()).toEqual([]);
  });
});
