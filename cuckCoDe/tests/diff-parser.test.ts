import { describe, expect, it } from 'vitest';
import { mergeFileDiffs, parseUnifiedDiff, synthesizeAddedDiff } from '../src/main/services/diff-parser';

const MODIFIED = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 import a from 'a';
-const x = 1;
+const x = 2;
+const y = 3;
 export {};
 // end
@@ -20,3 +21,3 @@ function foo() {
 context
-old line
+new line
 tail
\\ No newline at end of file
`;

describe('parseUnifiedDiff', () => {
  it('parses hunks, line numbers and counts', () => {
    const [f] = parseUnifiedDiff(MODIFIED);
    expect(f.path).toBe('src/app.ts');
    expect(f.kind).toBe('modified');
    expect(f.binary).toBe(false);
    expect(f.hunks).toHaveLength(2);
    expect(f.added).toBe(3);
    expect(f.deleted).toBe(2);
    const h1 = f.hunks[0];
    expect(h1).toMatchObject({ oldStart: 1, oldLines: 4, newStart: 1, newLines: 5 });
    expect(h1.lines.map((l) => l.type)).toEqual(['context', 'del', 'add', 'add', 'context', 'context']);
    expect(h1.lines[0]).toEqual({ type: 'context', oldNo: 1, newNo: 1, text: "import a from 'a';" });
    expect(h1.lines[1]).toEqual({ type: 'del', oldNo: 2, newNo: null, text: 'const x = 1;' });
    expect(h1.lines[2]).toEqual({ type: 'add', oldNo: null, newNo: 2, text: 'const x = 2;' });
    expect(h1.lines[3]).toEqual({ type: 'add', oldNo: null, newNo: 3, text: 'const y = 3;' });
    expect(h1.lines[4]).toMatchObject({ oldNo: 3, newNo: 4 });
    expect(f.hunks[1].header).toContain('function foo()');
    expect(f.hunks[1].lines.at(-1)?.text).toBe('tail'); // "\ No newline" marker is not a line
  });

  it('detects added and deleted files', () => {
    const added = parseUnifiedDiff(`diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+one
+two
`)[0];
    expect(added.kind).toBe('added');
    expect(added.path).toBe('new.txt');
    expect(added.added).toBe(2);
    expect(added.hunks[0].lines[1]).toEqual({ type: 'add', oldNo: null, newNo: 2, text: 'two' });

    const deleted = parseUnifiedDiff(`diff --git a/old.txt b/old.txt
deleted file mode 100644
index e69de29..0000000
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
`)[0];
    expect(deleted.kind).toBe('deleted');
    expect(deleted.path).toBe('old.txt');
    expect(deleted.deleted).toBe(2);
  });

  it('detects renames with and without content changes', () => {
    const [r] = parseUnifiedDiff(`diff --git a/a.txt b/b.txt
similarity index 90%
rename from a.txt
rename to b.txt
index 111..222 100644
--- a/a.txt
+++ b/b.txt
@@ -1 +1 @@
-hello
+hello world
`);
    expect(r.kind).toBe('renamed');
    expect(r.oldPath).toBe('a.txt');
    expect(r.path).toBe('b.txt');
    expect(r.added).toBe(1);
    const pure = parseUnifiedDiff(`diff --git a/x.txt b/y.txt
similarity index 100%
rename from x.txt
rename to y.txt
`)[0];
    expect(pure).toMatchObject({ kind: 'renamed', oldPath: 'x.txt', path: 'y.txt', hunks: [] });
  });

  it('flags binary files', () => {
    const [b] = parseUnifiedDiff(`diff --git a/logo.png b/logo.png
index 111..222 100644
Binary files a/logo.png and b/logo.png differ
`);
    expect(b.binary).toBe(true);
    expect(b.hunks).toEqual([]);
    expect(b.path).toBe('logo.png');
  });

  it('parses several files and paths with spaces', () => {
    const files = parseUnifiedDiff(`diff --git a/my file.txt b/my file.txt
index 1..2 100644
--- a/my file.txt\t
+++ b/my file.txt\t
@@ -1 +1 @@
-a
+b
diff --git a/two.txt b/two.txt
index 1..2 100644
--- a/two.txt
+++ b/two.txt
@@ -1 +1 @@
-x
+y
`);
    expect(files.map((f) => f.path)).toEqual(['my file.txt', 'two.txt']);
    expect(files.map((f) => f.added)).toEqual([1, 1]);
  });

  it('treats a content line starting with "--- " inside a hunk as data', () => {
    const [f] = parseUnifiedDiff(`diff --git a/a.md b/a.md
index 1..2 100644
--- a/a.md
+++ b/a.md
@@ -1,2 +1,1 @@
---- removed rule
 keep
`);
    expect(f.deleted).toBe(1);
    expect(f.hunks[0].lines[0]).toMatchObject({ type: 'del', text: '--- removed rule' });
  });

  it('handles CRLF output and empty input', () => {
    const [f] = parseUnifiedDiff(MODIFIED.replace(/\n/g, '\r\n'));
    expect(f.added).toBe(3);
    expect(parseUnifiedDiff('')).toEqual([]);
    expect(parseUnifiedDiff('garbage without headers')).toEqual([]);
  });
});

describe('synthesizeAddedDiff / mergeFileDiffs', () => {
  it('turns an untracked file into an all-added diff', () => {
    const d = synthesizeAddedDiff('n.txt', 'a\nb\nc\n');
    expect(d).toMatchObject({ path: 'n.txt', kind: 'untracked', added: 3, deleted: 0, binary: false, tooLarge: false });
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0].header).toBe('@@ -0,0 +1,3 @@');
    expect(d.hunks[0].lines.map((l) => l.newNo)).toEqual([1, 2, 3]);
  });
  it('handles empty files and files without trailing newline', () => {
    expect(synthesizeAddedDiff('e.txt', '').hunks).toEqual([]);
    expect(synthesizeAddedDiff('e.txt', 'only').added).toBe(1);
  });
  it('merges staged + unstaged parts of the same file', () => {
    const a = parseUnifiedDiff(MODIFIED)[0];
    const merged = mergeFileDiffs('src/app.ts', [a, a]);
    expect(merged.hunks).toHaveLength(4);
    expect(merged.added).toBe(6);
    expect(mergeFileDiffs('x', [])).toMatchObject({ path: 'x', hunks: [] });
  });
});
