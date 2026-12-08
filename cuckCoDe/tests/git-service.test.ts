import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GitService,
  kindFromXY,
  parseNumstatZ,
  parsePorcelainStatus,
  parseWorktreeList,
  slugify,
} from '../src/main/services/git-service';
import { samePath } from '../src/main/agent/security';
import { GIT_TEST_CONFIG, git, makeTempDir, removeDir } from './helpers/harness';

describe('pure git parsers', () => {
  it('parsePorcelainStatus: branch line, entries, renames, untracked', () => {
    const out = [
      '## main...origin/main [ahead 2, behind 1]',
      ' M src/a.ts',
      'A  new.ts',
      'R  renamed.ts',
      'old.ts',
      '?? untracked.txt',
      'UU conflict.txt',
      '',
    ].join('\0');
    const p = parsePorcelainStatus(out);
    expect(p).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
    expect(p.entries).toEqual([
      { x: ' ', y: 'M', path: 'src/a.ts' },
      { x: 'A', y: ' ', path: 'new.ts' },
      { x: 'R', y: ' ', path: 'renamed.ts', oldPath: 'old.ts' },
      { x: '?', y: '?', path: 'untracked.txt' },
      { x: 'U', y: 'U', path: 'conflict.txt' },
    ]);
    expect(parsePorcelainStatus('## No commits yet on main\0').branch).toBe('main');
    expect(parsePorcelainStatus('## HEAD (no branch)\0').branch).toBeNull();
    expect(parsePorcelainStatus('## feature\0')).toMatchObject({ branch: 'feature', upstream: null, ahead: 0 });
  });

  it('kindFromXY', () => {
    expect(kindFromXY('?', '?')).toBe('untracked');
    expect(kindFromXY('U', 'U')).toBe('conflicted');
    expect(kindFromXY('A', 'A')).toBe('conflicted');
    expect(kindFromXY('R', ' ')).toBe('renamed');
    expect(kindFromXY(' ', 'D')).toBe('deleted');
    expect(kindFromXY('A', ' ')).toBe('added');
    expect(kindFromXY(' ', 'M')).toBe('modified');
  });

  it('parseNumstatZ: normal, binary, rename', () => {
    const out = ['3\t1\tsrc/a.ts', '-\t-\timg.png', '0\t0\t', 'old.txt', 'new.txt', ''].join('\0');
    expect(parseNumstatZ(out)).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1, binary: false },
      { path: 'img.png', added: 0, deleted: 0, binary: true },
      { path: 'new.txt', added: 0, deleted: 0, binary: false },
    ]);
  });

  it('parseWorktreeList + slugify', () => {
    const list = parseWorktreeList(
      'worktree C:/repo\nHEAD abc123\nbranch refs/heads/main\n\nworktree C:/repo.worktrees/fix\nHEAD def456\nbranch refs/heads/cuck/fix\nlocked reason\n\nworktree C:/detached\nHEAD 999\ndetached\nprunable gone\n',
    );
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({ head: 'abc123', branch: 'main', locked: false });
    expect(list[1]).toMatchObject({ branch: 'cuck/fix', locked: true });
    expect(list[2]).toMatchObject({ branch: null, prunable: true });
    expect(slugify('Fix Auth Bug!')).toBe('fix-auth-bug');
    expect(slugify('  --a__b--  ')).toBe('a-b');
    expect(slugify('x'.repeat(60))).toHaveLength(40);
    expect(slugify('***')).toBe('');
  });
});

describe('GitService on a temp repository', () => {
  const tmps: string[] = [];
  afterAll(() => tmps.forEach(removeDir));

  let tmp: string;
  let repo: string;
  let host: { root: string; getRoot(): string; setRoot(p: string): void };
  let svc: GitService;

  const write = (rel: string, content: string, dir = host.root) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };

  beforeEach(() => {
    tmp = makeTempDir('cuck-git');
    tmps.push(tmp);
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    host = {
      root: repo,
      getRoot() {
        return this.root;
      },
      setRoot(p: string) {
        this.root = p;
      },
    };
    svc = new GitService(host, { configArgs: GIT_TEST_CONFIG });
    write('a.txt', 'one\ntwo\nthree\n');
    write('src/b.ts', 'export const b = 1;\n');
    write('gone.txt', 'bye\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'initial');
  });

  it('reports non-git folders and missing roots gracefully', async () => {
    const plain = makeTempDir('cuck-plain');
    tmps.push(plain);
    host.root = plain;
    const st = await svc.status();
    expect(st.isGit).toBe(false);
    expect(st.files).toEqual([]);
    expect((await svc.info(plain)).isGit).toBe(false);
    await expect(svc.stage(['a.txt'])).rejects.toThrow(/non è un repository git/);
    const none = new GitService({ getRoot: () => null, setRoot: () => undefined });
    expect((await none.status()).isGit).toBe(false);
    expect(await none.listWorktrees()).toEqual([]);
  });

  it('status: clean tree, then modified / untracked / deleted with line counts', async () => {
    const clean = await svc.status();
    expect(clean).toMatchObject({ isGit: true, branch: 'main', files: [], totalAdded: 0, totalDeleted: 0 });

    write('a.txt', 'one\nTWO\nthree\nfour\n'); // +2 -1
    write('new.txt', 'x\ny\nz\n'); // untracked, 3 lines
    write('bin.dat', 'ab\0cd');
    fs.rmSync(path.join(repo, 'gone.txt'));
    const st = await svc.status();
    const byPath = Object.fromEntries(st.files.map((f) => [f.path, f]));
    expect(byPath['a.txt']).toMatchObject({ kind: 'modified', staged: false, unstaged: true, added: 2, deleted: 1 });
    expect(byPath['new.txt']).toMatchObject({ kind: 'untracked', added: 3, deleted: 0, unstaged: true, staged: false });
    expect(byPath['bin.dat']).toMatchObject({ kind: 'untracked', binary: true });
    expect(byPath['gone.txt']).toMatchObject({ kind: 'deleted', added: 0, deleted: 1 });
    expect(st.totalAdded).toBe(5);
    expect(st.totalDeleted).toBe(2);
  });

  it('status: staged flags and rename detection', async () => {
    git(repo, 'mv', 'a.txt', 'renamed.txt');
    write('src/b.ts', 'export const b = 2;\n');
    await svc.stage(['src/b.ts']);
    const st = await svc.status();
    const r = st.files.find((f) => f.path === 'renamed.txt');
    expect(r).toMatchObject({ kind: 'renamed', oldPath: 'a.txt', staged: true });
    expect(st.files.find((f) => f.path === 'src/b.ts')).toMatchObject({ staged: true, unstaged: false, added: 1, deleted: 1 });
  });

  it('status works on a repo with no commits', async () => {
    const fresh = path.join(tmp, 'fresh');
    fs.mkdirSync(fresh);
    git(fresh, 'init', '-b', 'main');
    host.root = fresh;
    write('f.txt', 'hello\n');
    let st = await svc.status();
    expect(st).toMatchObject({ isGit: true, branch: 'main' });
    expect(st.files[0]).toMatchObject({ path: 'f.txt', kind: 'untracked' });
    await svc.stage(['f.txt']);
    st = await svc.status();
    expect(st.files[0]).toMatchObject({ kind: 'added', staged: true, added: 1 });
    const d = await svc.diff('f.txt');
    expect(d.added).toBe(1);
    await svc.unstage(['f.txt']);
    expect((await svc.status()).files[0].kind).toBe('untracked');
  });

  it('diff: modified, untracked, deleted, binary, unknown', async () => {
    write('a.txt', 'one\nTWO\nthree\n');
    write('new.txt', 'x\ny\n');
    write('bin.dat', 'ab\0cd');
    fs.rmSync(path.join(repo, 'gone.txt'));

    const mod = await svc.diff('a.txt');
    expect(mod).toMatchObject({ path: 'a.txt', kind: 'modified', added: 1, deleted: 1, binary: false, tooLarge: false });
    expect(mod.hunks[0].lines.some((l) => l.type === 'del' && l.text === 'two')).toBe(true);
    expect(mod.hunks[0].lines.some((l) => l.type === 'add' && l.text === 'TWO')).toBe(true);

    const untracked = await svc.diff('new.txt');
    expect(untracked).toMatchObject({ kind: 'untracked', added: 2, deleted: 0 });
    expect(untracked.hunks[0].lines.every((l) => l.type === 'add')).toBe(true);

    expect(await svc.diff('bin.dat')).toMatchObject({ kind: 'untracked', binary: true, hunks: [] });
    expect(await svc.diff('gone.txt')).toMatchObject({ kind: 'deleted', deleted: 1 });
    expect((await svc.diff('src/b.ts')).hunks).toEqual([]); // unchanged file
    await expect(svc.diff('../outside.txt')).rejects.toThrow(/fuori dal workspace/);
  });

  it('diff: staged + unstaged changes are shown against HEAD; huge diffs are capped', async () => {
    write('a.txt', 'one\ntwo\nthree\nstaged\n');
    await svc.stage(['a.txt']);
    write('a.txt', 'one\ntwo\nthree\nstaged\nunstaged\n');
    const d = await svc.diff('a.txt');
    expect(d.added).toBe(2);
    write('big.txt', 'line of text\n'.repeat(60_000)); // ~780 KB > 400 KB cap
    git(repo, 'add', 'big.txt');
    const big = await svc.diff('big.txt');
    expect(big.tooLarge).toBe(true);
    expect(big.hunks).toEqual([]);
    expect(big.added).toBe(60_000);
  });

  it('rawDiff returns unified text for the git_diff tool', async () => {
    write('a.txt', 'changed\n');
    const all = await svc.rawDiff();
    expect(all).toContain('diff --git a/a.txt b/a.txt');
    expect(await svc.rawDiff('src/b.ts')).toBe('');
  });

  it('stage / unstage / commit', async () => {
    write('a.txt', 'one\ntwo\nthree\nfour\n');
    write('c.txt', 'c\n');
    await expect(svc.commit('nothing staged')).rejects.toThrow(/Nessuna modifica in stage/);
    await svc.stage(['a.txt']);
    let st = await svc.status();
    expect(st.files.find((f) => f.path === 'a.txt')?.staged).toBe(true);
    expect(st.files.find((f) => f.path === 'c.txt')?.staged).toBe(false);
    await svc.unstage(['a.txt']);
    st = await svc.status();
    expect(st.files.find((f) => f.path === 'a.txt')).toMatchObject({ staged: false, unstaged: true });
    await svc.stage(['a.txt']);

    await expect(svc.commit('   ')).rejects.toThrow(/vuoto/);
    const res = await svc.commit('aggiorna a.txt');
    expect(res.summary).toBe('aggiorna a.txt');
    expect(res.hash).toMatch(/^[0-9a-f]{7,}$/);
    expect(git(repo, 'log', '-1', '--pretty=%s').trim()).toBe('aggiorna a.txt');
    st = await svc.status();
    expect(st.files.map((f) => f.path)).toEqual(['c.txt']);

    const all = await svc.commit('tutto', { all: true });
    expect(all.summary).toBe('tutto');
    expect((await svc.status()).files).toEqual([]);
  });

  it('stage rejects paths outside the repo and .git', async () => {
    await expect(svc.stage(['../x'])).rejects.toThrow(/fuori dal workspace/);
    await expect(svc.stage(['.git/config'])).rejects.toThrow(/\.git/);
    await expect(svc.stage([])).rejects.toThrow(/Nessun percorso/);
  });

  it('discard: restores tracked files and deletes untracked ones', async () => {
    write('a.txt', 'broken\n');
    write('src/b.ts', 'staged change\n');
    await svc.stage(['src/b.ts']);
    write('junk/x.txt', 'junk\n');
    await svc.discard(['a.txt', 'src/b.ts', 'junk/x.txt']);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(fs.readFileSync(path.join(repo, 'src/b.ts'), 'utf8')).toBe('export const b = 1;\n');
    expect(fs.existsSync(path.join(repo, 'junk/x.txt'))).toBe(false);
    expect((await svc.status()).files).toEqual([]);
  });

  it('discardAll: reset --hard + clean', async () => {
    write('a.txt', 'broken\n');
    write('extra/y.txt', 'y\n');
    fs.rmSync(path.join(repo, 'gone.txt'));
    await svc.stage(['a.txt']);
    await svc.discardAll();
    expect((await svc.status()).files).toEqual([]);
    expect(fs.existsSync(path.join(repo, 'gone.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'extra'))).toBe(false);
  });

  it('branches lists local branches', async () => {
    git(repo, 'branch', 'feature-x');
    const b = await svc.branches();
    expect(b).toEqual(expect.arrayContaining(['main', 'feature-x']));
  });

  it('worktrees: create -> list -> switch -> merge -> remove', async () => {
    const wt = await svc.createWorktree({ name: 'Feature X!' });
    const expectedPath = path.join(tmp, 'repo.worktrees', 'feature-x');
    expect(samePath(wt.path, expectedPath)).toBe(true);
    expect(wt).toMatchObject({ branch: 'cuck/feature-x', isMain: false, isActive: true, managedByCuck: true });
    expect(samePath(host.root, expectedPath)).toBe(true); // becomes the active root

    let list = await svc.listWorktrees();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ isMain: true, isActive: false, branch: 'main', managedByCuck: false });
    expect(list[1].isActive).toBe(true);
    const info = await svc.info(wt.path);
    expect(info).toMatchObject({ isGit: true, isWorktree: true, branch: 'cuck/feature-x' });
    expect(samePath(info.mainWorktree ?? '', repo)).toBe(true);

    await expect(svc.createWorktree({ name: 'feature-x' })).rejects.toThrow(/esiste già|already/i);
    await expect(svc.createWorktree({ name: '!!!' })).rejects.toThrow(/Nome del worktree non valido/);
    await expect(svc.createWorktree({ name: 'ok', baseRef: '--evil' })).rejects.toThrow(/Riferimento base non valido/);

    // work in the worktree (uncommitted), switch back to main
    write('feature.txt', 'from worktree\n', wt.path);
    const back = await svc.switchWorktree(repo);
    expect(back).toMatchObject({ isWorktree: false, branch: 'main' });
    expect(samePath(host.root, repo)).toBe(true);
    await expect(svc.switchWorktree(path.join(tmp, 'nowhere'))).rejects.toThrow(/non è un worktree/);

    // merge without a commit message while dirty -> error
    await expect(svc.mergeWorktree(wt.path, {})).rejects.toThrow(/modifiche non committate/);

    const merged = await svc.mergeWorktree(wt.path, { commitMessage: 'aggiungi feature' });
    expect(merged).toMatchObject({ ok: true, mergedBranch: 'cuck/feature-x', into: 'main', conflicts: [] });
    expect(merged.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('from worktree\n');
    expect(git(repo, 'log', '-1', '--pretty=%s').trim()).toBe('Merge cuck/feature-x');

    // remove (worktree + branch)
    await svc.removeWorktree(wt.path, { deleteBranch: true });
    list = await svc.listWorktrees();
    expect(list).toHaveLength(1);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(git(repo, 'branch', '--list', 'cuck/feature-x').trim()).toBe('');
  });

  it('removeWorktree refuses the main worktree and leaves the active worktree first', async () => {
    await expect(svc.removeWorktree(repo, { deleteBranch: false })).rejects.toThrow(/principale/);
    const wt = await svc.createWorktree({ name: 'tmp-wt' });
    expect(samePath(host.root, wt.path)).toBe(true);
    await svc.removeWorktree(wt.path, { deleteBranch: false });
    expect(samePath(host.root, repo)).toBe(true);
    expect(git(repo, 'branch', '--list', 'cuck/tmp-wt').trim()).toContain('cuck/tmp-wt'); // branch kept
    await expect(svc.mergeWorktree(repo, {})).rejects.toThrow(/principale/);
  });

  it('mergeWorktree with removeAfter cleans up and returns to main', async () => {
    const wt = await svc.createWorktree({ name: 'cleanup' });
    write('x.txt', 'x\n', wt.path);
    const r = await svc.mergeWorktree(wt.path, { commitMessage: 'x', removeAfter: true });
    expect(r.ok).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect((await svc.listWorktrees()).length).toBe(1);
    expect(samePath(host.root, repo)).toBe(true);
    expect(git(repo, 'branch', '--list', 'cuck/cleanup').trim()).toBe('');
  });

  it('merge conflict -> ok:false with conflicting files and the merge is aborted', async () => {
    const wt = await svc.createWorktree({ name: 'conflict' });
    write('a.txt', 'one\nWORKTREE\nthree\n', wt.path);
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '-m', 'wt change');
    await svc.switchWorktree(repo);
    write('a.txt', 'one\nMAIN\nthree\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'main change');

    const res = await svc.mergeWorktree(wt.path, { removeAfter: true });
    expect(res.ok).toBe(false);
    expect(res.conflicts).toEqual(['a.txt']);
    expect(res.commit).toBeNull();
    expect(res.into).toBe('main');
    // aborted: no MERGE_HEAD, clean tree, main content intact, worktree still there
    expect(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect((await svc.status()).files).toEqual([]);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\nMAIN\nthree\n');
    expect(fs.existsSync(wt.path)).toBe(true);
    expect((await svc.listWorktrees()).length).toBe(2);
  });

  it('mergeWorktree refuses a dirty main worktree', async () => {
    const wt = await svc.createWorktree({ name: 'dirtymain' });
    write('w.txt', 'w\n', wt.path);
    git(wt.path, 'add', '-A');
    git(wt.path, 'commit', '-m', 'w');
    await svc.switchWorktree(repo);
    write('a.txt', 'dirty main\n');
    await expect(svc.mergeWorktree(wt.path, {})).rejects.toThrow(/worktree principale ha modifiche/);
  });
});
