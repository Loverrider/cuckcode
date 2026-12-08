// Pure unified-diff parser (git diff output) -> FileDiff[] used by the diff viewer.
import type { DiffHunk, DiffLine, FileDiff, GitChangeKind } from '../../shared/types';

function unquote(p: string): string {
  const t = p.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t
      .slice(1, -1)
      .replace(/\\(["\\])/g, '$1')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return t;
}

function stripPrefix(p: string): string {
  const t = unquote(p).replace(/\t.*$/, '');
  return /^[ab]\//.test(t) ? t.slice(2) : t;
}

function emptyFile(path: string): FileDiff {
  return { path, kind: 'modified', binary: false, hunks: [], added: 0, deleted: 0, tooLarge: false };
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  if (!text) return files;
  const lines = text.split(/\r?\n/);

  let cur: FileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let sawOld: string | null = null;
  let sawNew: string | null = null;

  const finishFile = () => {
    if (!cur) return;
    if (cur.kind === 'modified' && sawOld === '/dev/null') cur.kind = 'added';
    if (cur.kind === 'modified' && sawNew === '/dev/null') cur.kind = 'deleted';
    files.push(cur);
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finishFile();
      const rest = line.slice('diff --git '.length);
      const m = /^"?a\/(.+?)"? "?b\/(.+?)"?$/.exec(rest);
      const eq = m ? m[2] : '';
      cur = emptyFile(m ? unquote(eq) : rest);
      hunk = null;
      sawOld = null;
      sawNew = null;
      continue;
    }
    if (!cur) continue;

    if (!hunk) {
      if (line.startsWith('new file mode')) cur.kind = 'added';
      else if (line.startsWith('deleted file mode')) cur.kind = 'deleted';
      else if (line.startsWith('rename from ')) {
        cur.kind = 'renamed';
        cur.oldPath = unquote(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) cur.path = unquote(line.slice('rename to '.length));
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) cur.binary = true;
      else if (line.startsWith('--- ')) {
        sawOld = stripPrefix(line.slice(4));
        if (sawOld !== '/dev/null' && cur.kind !== 'renamed') cur.path = sawOld;
        continue;
      } else if (line.startsWith('+++ ')) {
        sawNew = stripPrefix(line.slice(4));
        if (sawNew !== '/dev/null' && cur.kind !== 'renamed') cur.path = sawNew;
        continue;
      }
    }

    const h = HUNK_RE.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      hunk = {
        header: line,
        oldStart: oldNo,
        oldLines: h[2] === undefined ? 1 : Number(h[2]),
        newStart: newNo,
        newLines: h[4] === undefined ? 1 : Number(h[4]),
        lines: [],
      };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"

    const ch = line[0];
    let dl: DiffLine;
    if (ch === '+') {
      dl = { type: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) };
      cur.added++;
    } else if (ch === '-') {
      dl = { type: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) };
      cur.deleted++;
    } else if (ch === ' ') {
      dl = { type: 'context', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) };
    } else if (line === '') {
      // trailing empty line of the whole diff, or an empty context line stripped by some tools
      continue;
    } else {
      continue;
    }
    hunk.lines.push(dl);
  }
  finishFile();
  return files;
}

/** Builds an "all lines added" diff for an untracked text file. */
export function synthesizeAddedDiff(path: string, content: string, kind: GitChangeKind = 'untracked'): FileDiff {
  const rawLines = content.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const hunks: DiffHunk[] = [];
  if (rawLines.length > 0) {
    hunks.push({
      header: `@@ -0,0 +1,${rawLines.length} @@`,
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: rawLines.length,
      lines: rawLines.map((text, i) => ({ type: 'add' as const, oldNo: null, newNo: i + 1, text })),
    });
  }
  return { path, kind, binary: false, hunks, added: rawLines.length, deleted: 0, tooLarge: false };
}

/** Merges several FileDiff entries for the same path (e.g. staged + unstaged on repos without HEAD). */
export function mergeFileDiffs(path: string, parts: FileDiff[]): FileDiff {
  const base: FileDiff = parts[0] ? { ...parts[0], path, hunks: [], added: 0, deleted: 0 } : emptyFile(path);
  for (const p of parts) {
    base.hunks.push(...p.hunks);
    base.added += p.added;
    base.deleted += p.deleted;
    base.binary = base.binary || p.binary;
  }
  return base;
}
