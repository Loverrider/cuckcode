import { describe, expect, it } from 'vitest';
import { lineDiff } from '../src/main/vault/line-diff';

const lines = (n: number, prefix = 'riga') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n');

describe('lineDiff', () => {
  it('identical texts yield no hunks', () => {
    expect(lineDiff('a\nb\n', 'a\nb\n')).toEqual({ hunks: [], added: 0, deleted: 0, truncated: false });
  });

  it('a single replaced line gives one hunk with 3 lines of context and correct numbering', () => {
    const before = lines(20);
    const after = before.replace('riga 10', 'riga dieci');
    const d = lineDiff(before, after);
    expect(d).toMatchObject({ added: 1, deleted: 1, truncated: false });
    expect(d.hunks).toHaveLength(1);
    const h = d.hunks[0];
    expect(h.header).toBe('@@ -7,7 +7,7 @@');
    expect(h.lines.map((l) => l.type)).toEqual(['context', 'context', 'context', 'del', 'add', 'context', 'context', 'context']);
    const del = h.lines.find((l) => l.type === 'del')!;
    const add = h.lines.find((l) => l.type === 'add')!;
    expect([del.text, del.oldNo, del.newNo]).toEqual(['riga 10', 10, null]);
    expect([add.text, add.oldNo, add.newNo]).toEqual(['riga dieci', null, 10]);
  });

  it('far apart changes make separate hunks; an insertion and a deletion are counted', () => {
    const before = lines(40);
    const after = before.replace('riga 5\n', 'riga 5\nnuova\n').replace('riga 35\n', '');
    const d = lineDiff(before, after);
    expect(d.hunks).toHaveLength(2);
    expect(d).toMatchObject({ added: 1, deleted: 1 });
  });

  it('a new file diffs against empty (-0,0) and counts every line as added', () => {
    const d = lineDiff('', 'a\nb\nc\n');
    expect(d).toMatchObject({ added: 3, deleted: 0, truncated: false });
    expect(d.hunks[0].header).toBe('@@ -0,0 +1,3 @@');
    expect(d.hunks[0].lines.every((l) => l.type === 'add' && l.oldNo === null)).toBe(true);
  });

  it('deleting everything works and CRLF is normalized', () => {
    const d = lineDiff('a\r\nb\r\n', '');
    expect(d).toMatchObject({ added: 0, deleted: 2 });
    expect(d.hunks[0].lines.map((l) => l.text)).toEqual(['a', 'b']);
    expect(lineDiff('a\r\nb\r\n', 'a\nb\n').hunks).toEqual([]);
  });

  it('is capped at ~200 emitted lines and flags truncated while still counting everything', () => {
    const d = lineDiff('', lines(500));
    const emitted = d.hunks.reduce((n, h) => n + h.lines.length, 0);
    expect(emitted).toBe(200);
    expect(d.truncated).toBe(true);
    expect(d.added).toBe(500);
  });

  it('huge replaced blocks do not blow up (coarse fallback)', () => {
    const d = lineDiff(lines(3000, 'a'), lines(3000, 'b'));
    expect(d.added).toBe(3000);
    expect(d.deleted).toBe(3000);
    expect(d.truncated).toBe(true);
  });
});
