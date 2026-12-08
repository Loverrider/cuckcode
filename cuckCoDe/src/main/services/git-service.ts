// Git service: every command uses execFile('git', args, { cwd }) (never shell strings). No electron imports.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  CommitResult,
  FileDiff,
  GitChangeKind,
  GitFileChange,
  GitStatus,
  MergeResult,
  WorkspaceInfo,
  Worktree,
} from '../../shared/types';
import { resolveInside, samePath } from '../agent/security';
import { mergeFileDiffs, parseUnifiedDiff, synthesizeAddedDiff } from './diff-parser';

export interface GitHost {
  getRoot(): string | null;
  /** Makes `path` the active workspace root (called after worktree create/switch/remove/merge). */
  setRoot(path: string): void | Promise<unknown>;
}

export interface GitServiceOptions {
  /** Extra leading git args, e.g. ['-c','user.name=test','-c','user.email=test@example.com'] (tests). */
  configArgs?: string[];
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

// ---------------------------------------------------------------- pure parsers (exported for tests)
export interface PorcelainEntry {
  x: string;
  y: string;
  path: string;
  oldPath?: string;
}

export interface PorcelainStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: PorcelainEntry[];
}

export function parsePorcelainStatus(out: string): PorcelainStatus {
  const tokens = out.split('\0');
  const result: PorcelainStatus = { branch: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('## ')) {
      const head = t.slice(3);
      if (head.startsWith('HEAD (no branch)')) {
        result.branch = null;
      } else {
        const m = /^(?:No commits yet on |Initial commit on )?(.+?)(?:\.\.\.(\S+?))?(?: \[(.*)\])?$/.exec(head);
        if (m) {
          result.branch = m[1];
          result.upstream = m[2] ?? null;
          const ab = m[3] ?? '';
          result.ahead = Number(/ahead (\d+)/.exec(ab)?.[1] ?? 0);
          result.behind = Number(/behind (\d+)/.exec(ab)?.[1] ?? 0);
        }
      }
      continue;
    }
    if (t.length < 4) continue;
    const entry: PorcelainEntry = { x: t[0], y: t[1], path: t.slice(3) };
    if (entry.x === 'R' || entry.x === 'C' || entry.y === 'R' || entry.y === 'C') {
      entry.oldPath = tokens[++i];
    }
    result.entries.push(entry);
  }
  return result;
}

export function kindFromXY(x: string, y: string): GitChangeKind {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflicted';
  if (x === 'R' || x === 'C' || y === 'R' || y === 'C') return 'renamed';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'A') return 'added';
  return 'modified';
}

export interface NumstatEntry {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export function parseNumstatZ(out: string): NumstatEntry[] {
  const tokens = out.split('\0');
  const res: NumstatEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(tokens[i]);
    if (!m) continue;
    let p = m[3];
    if (p === '') {
      i += 1; // old path
      p = tokens[++i] ?? '';
    }
    const binary = m[1] === '-';
    res.push({ path: p, added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary });
  }
  return res;
}

export function parseWorktreeList(out: string): Array<{ path: string; head: string; branch: string | null; locked: boolean; prunable: boolean; bare: boolean }> {
  const blocks = out.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
  return blocks.map((b) => {
    const wt = { path: '', head: '', branch: null as string | null, locked: false, prunable: false, bare: false };
    for (const line of b.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wt.path = path.normalize(line.slice('worktree '.length));
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'bare') wt.bare = true;
      else if (line.startsWith('locked')) wt.locked = true;
      else if (line.startsWith('prunable')) wt.prunable = true;
    }
    return wt;
  });
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/, '');
}

const DIFF_CAP = 400 * 1024;
const TEXT_COUNT_CAP = 1024 * 1024;

function emptyStatus(): GitStatus {
  return { isGit: false, branch: null, upstream: null, ahead: 0, behind: 0, files: [], totalAdded: 0, totalDeleted: 0 };
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

function countLines(text: string): number {
  if (text === '') return 0;
  const n = text.split('\n').length - 1;
  return text.endsWith('\n') ? n : n + 1;
}

const NO_EXEC_DIFF = ['--no-ext-diff', '--no-textconv'];

/**
 * A hostile .git/config must not be able to run programs through read commands: diff/show/log never use external
 * diff drivers or textconv filters, and status/diff/log/show run with core.fsmonitor disabled.
 */
export function hardenGitArgs(globalArgs: string[], args: string[]): string[] {
  const sub = args[0];
  const readCmds = ['status', 'diff', 'log', 'show'];
  const pre = readCmds.includes(sub) ? [...globalArgs, '-c', 'core.fsmonitor=false'] : globalArgs;
  const post = sub === 'diff' || sub === 'show' || sub === 'log' ? [sub, ...NO_EXEC_DIFF, ...args.slice(1)] : args;
  return [...pre, ...post];
}

export class GitService {
  private identity: string[] | null = null;

  constructor(
    private readonly host: GitHost,
    private readonly opts: GitServiceOptions = {},
  ) {}

  // ------------------------------------------------------------ plumbing
  private async getIdentityArgs(cwd: string): Promise<string[]> {
    if (this.opts.configArgs) return this.opts.configArgs;
    if (this.identity) return this.identity;
    const email = await this.rawRun(['config', 'user.email'], cwd);
    const name = await this.rawRun(['config', 'user.name'], cwd);
    this.identity =
      email.stdout.trim() && name.stdout.trim() ? [] : ['-c', 'user.name=cuckCoDe', '-c', 'user.email=cuckcode@localhost'];
    return this.identity;
  }

  private rawRun(args: string[], cwd: string, input?: string): Promise<RunResult> {
    const full = hardenGitArgs(['--literal-pathspecs', '-c', 'core.quotepath=false', ...(this.opts.configArgs ?? [])], args);
    return new Promise((resolve) => {
      const child = execFile(
        'git',
        full,
        {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        },
        (err, stdout, stderr) => {
          let code = 0;
          let extra = '';
          if (err) {
            const c = (err as NodeJS.ErrnoException & { code?: number | string }).code;
            code = typeof c === 'number' ? c : -1;
            if (code === -1) extra = err.message;
          }
          resolve({ stdout: String(stdout), stderr: String(stderr) + extra, code });
        },
      );
      if (input !== undefined) child.stdin?.end(input);
    });
  }

  /** Runs git; `write` commands get a fallback identity when none is configured. */
  async run(args: string[], cwd: string, write = false): Promise<RunResult> {
    if (write) {
      const ident = await this.getIdentityArgs(cwd);
      if (ident.length && !this.opts.configArgs) return this.rawRun([...ident, ...args], cwd);
    }
    return this.rawRun(args, cwd);
  }

  private async runOk(args: string[], cwd: string, write = false): Promise<RunResult> {
    const res = await this.run(args, cwd, write);
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-6).join('\n');
      throw new Error(`Errore git (${args[0]}): ${detail || `codice ${res.code}`}`);
    }
    return res;
  }

  private requireRoot(): string {
    const root = this.host.getRoot();
    if (!root) throw new Error('Nessun workspace aperto.');
    return root;
  }

  private async requireGitRoot(): Promise<string> {
    const root = this.requireRoot();
    if (!(await this.toplevel(root))) throw new Error('Il workspace non è un repository git.');
    return root;
  }

  private async hasHead(cwd: string): Promise<boolean> {
    return (await this.run(['rev-parse', '--verify', '-q', 'HEAD'], cwd)).code === 0;
  }

  // ------------------------------------------------------------ repo info
  async toplevel(dir: string): Promise<string | null> {
    const res = await this.run(['rev-parse', '--show-toplevel'], dir);
    if (res.code !== 0) return null;
    const t = res.stdout.trim();
    return t ? path.normalize(t) : null;
  }

  async info(root: string): Promise<WorkspaceInfo> {
    const name = path.basename(root) || root;
    const top = await this.toplevel(root);
    if (!top) return { root, name, isGit: false, mainWorktree: null, branch: null, isWorktree: false, head: null };
    const [branchRes, headRes, wts] = await Promise.all([
      this.run(['symbolic-ref', '--short', '-q', 'HEAD'], root),
      this.run(['rev-parse', '--short', 'HEAD'], root),
      this.worktreesAt(root),
    ]);
    const main = wts[0]?.path ?? top;
    return {
      root,
      name,
      isGit: true,
      mainWorktree: main,
      branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
      isWorktree: !samePath(top, main),
      head: headRes.code === 0 ? headRes.stdout.trim() || null : null,
    };
  }

  // ------------------------------------------------------------ status / diff
  async status(): Promise<GitStatus> {
    const root = this.host.getRoot();
    if (!root) return emptyStatus();
    const st = await this.run(['status', '--porcelain=v1', '-z', '-b', '-uall'], root);
    if (st.code !== 0) return emptyStatus();
    const parsed = parsePorcelainStatus(st.stdout);
    const [staged, unstaged] = await Promise.all([
      this.run(['diff', '--cached', '--numstat', '-z'], root),
      this.run(['diff', '--numstat', '-z'], root),
    ]);
    const counts = new Map<string, { added: number; deleted: number; binary: boolean }>();
    for (const list of [parseNumstatZ(staged.stdout), parseNumstatZ(unstaged.stdout)]) {
      for (const n of list) {
        const prev = counts.get(n.path) ?? { added: 0, deleted: 0, binary: false };
        counts.set(n.path, { added: prev.added + n.added, deleted: prev.deleted + n.deleted, binary: prev.binary || n.binary });
      }
    }

    const files: GitFileChange[] = [];
    for (const e of parsed.entries) {
      const kind = kindFromXY(e.x, e.y);
      const change: GitFileChange = {
        path: e.path,
        kind,
        staged: e.x !== ' ' && e.x !== '?',
        unstaged: e.y !== ' ',
        added: 0,
        deleted: 0,
        binary: false,
      };
      if (e.oldPath) change.oldPath = e.oldPath;
      if (kind === 'untracked') {
        const c = await this.countUntracked(root, e.path);
        change.added = c.added;
        change.binary = c.binary;
      } else {
        const c = counts.get(e.path);
        if (c) {
          change.added = c.added;
          change.deleted = c.deleted;
          change.binary = c.binary;
        }
      }
      files.push(change);
    }
    return {
      isGit: true,
      branch: parsed.branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      files,
      totalAdded: files.reduce((a, f) => a + f.added, 0),
      totalDeleted: files.reduce((a, f) => a + f.deleted, 0),
    };
  }

  private async countUntracked(root: string, rel: string): Promise<{ added: number; binary: boolean }> {
    try {
      const abs = resolveInside(root, rel);
      const stat = await fsp.stat(abs);
      if (!stat.isFile()) return { added: 0, binary: false };
      if (stat.size >= TEXT_COUNT_CAP) return { added: 0, binary: false };
      const buf = await fsp.readFile(abs);
      if (isBinaryBuffer(buf)) return { added: 0, binary: true };
      return { added: countLines(buf.toString('utf8')), binary: false };
    } catch {
      return { added: 0, binary: false };
    }
  }

  async diff(relPath: string): Promise<FileDiff> {
    const root = await this.requireGitRoot();
    const abs = resolveInside(root, relPath);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const st = await this.run(['status', '--porcelain=v1', '-z', '-uall', '--', rel], root);
    const entry = parsePorcelainStatus(st.stdout).entries.find((e) => e.path === rel) ?? parsePorcelainStatus(st.stdout).entries[0];
    const empty: FileDiff = { path: rel, kind: 'modified', binary: false, hunks: [], added: 0, deleted: 0, tooLarge: false };
    if (!entry) return empty;
    const kind = kindFromXY(entry.x, entry.y);

    if (kind === 'untracked') {
      const stat = await fsp.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) return { ...empty, kind };
      if (stat.size > DIFF_CAP) return { ...empty, kind, tooLarge: true };
      const buf = await fsp.readFile(abs);
      if (isBinaryBuffer(buf)) return { ...empty, kind, binary: true };
      return synthesizeAddedDiff(rel, buf.toString('utf8'), 'untracked');
    }

    const paths = entry.oldPath ? [rel, entry.oldPath] : [rel];
    let text: string;
    if (await this.hasHead(root)) {
      text = (await this.run(['diff', 'HEAD', '--no-color', '-M', '--', ...paths], root)).stdout;
    } else {
      const cached = (await this.run(['diff', '--cached', '--no-color', '--', ...paths], root)).stdout;
      const work = (await this.run(['diff', '--no-color', '--', ...paths], root)).stdout;
      text = `${cached}\n${work}`;
    }
    if (text.length > DIFF_CAP) {
      const added = (text.match(/^\+(?!\+\+)/gm) ?? []).length;
      const deleted = (text.match(/^-(?!--)/gm) ?? []).length;
      return { ...empty, kind, added, deleted, tooLarge: true };
    }
    const parsed = parseUnifiedDiff(text);
    if (parsed.length === 0) return { ...empty, kind };
    const merged = mergeFileDiffs(rel, parsed);
    merged.kind = kind === 'modified' ? parsed[0].kind : kind;
    if (entry.oldPath) merged.oldPath = entry.oldPath;
    return merged;
  }

  /** Raw unified diff text for the agent's git_diff tool. */
  async rawDiff(relPath?: string): Promise<string> {
    const root = await this.requireGitRoot();
    const tail: string[] = [];
    if (relPath) {
      const abs = resolveInside(root, relPath);
      tail.push('--', path.relative(root, abs).split(path.sep).join('/'));
    }
    if (await this.hasHead(root)) {
      return (await this.run(['diff', 'HEAD', '--no-color', ...tail], root)).stdout;
    }
    const cached = (await this.run(['diff', '--cached', '--no-color', ...tail], root)).stdout;
    const work = (await this.run(['diff', '--no-color', ...tail], root)).stdout;
    return `${cached}${work}`;
  }

  async branches(): Promise<string[]> {
    const root = this.host.getRoot();
    if (!root) return [];
    const res = await this.run(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], root);
    if (res.code !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.endsWith('/HEAD'));
  }

  // ------------------------------------------------------------ staging / commit / discard
  private checkedPaths(root: string, paths: string[]): string[] {
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('Nessun percorso specificato.');
    return paths.map((p) => path.relative(root, resolveInside(root, p, { write: true })).split(path.sep).join('/') || '.');
  }

  async stage(paths: string[]): Promise<void> {
    const root = await this.requireGitRoot();
    await this.runOk(['add', '--', ...this.checkedPaths(root, paths)], root);
  }

  async unstage(paths: string[]): Promise<void> {
    const root = await this.requireGitRoot();
    const list = this.checkedPaths(root, paths);
    if (await this.hasHead(root)) await this.runOk(['restore', '--staged', '--', ...list], root);
    else await this.runOk(['rm', '--cached', '-r', '-q', '--', ...list], root);
  }

  async commit(message: string, opts: { all?: boolean } = {}): Promise<CommitResult> {
    const root = await this.requireGitRoot();
    const msg = (message ?? '').trim();
    if (!msg) throw new Error('Il messaggio di commit è vuoto.');
    if (opts.all) await this.runOk(['add', '-A'], root);
    const staged = await this.run(['diff', '--cached', '--quiet'], root);
    if (staged.code === 0) throw new Error('Nessuna modifica in stage da committare.');
    await this.runOk(['commit', '-m', msg], root, true);
    const hash = (await this.runOk(['rev-parse', '--short', 'HEAD'], root)).stdout.trim();
    const summary = (await this.runOk(['log', '-1', '--pretty=%s'], root)).stdout.trim();
    return { hash, summary };
  }

  async discard(paths: string[]): Promise<void> {
    const root = await this.requireGitRoot();
    const list = this.checkedPaths(root, paths);
    const head = await this.hasHead(root);
    for (const rel of list) {
      const st = await this.run(['status', '--porcelain=v1', '-z', '-uall', '--', rel], root);
      const entries = parsePorcelainStatus(st.stdout).entries;
      if (entries.length === 0) continue;
      for (const e of entries) {
        const abs = resolveInside(root, e.path, { write: true });
        if (e.x === '?' && e.y === '?') {
          await fsp.rm(abs, { recursive: true, force: true });
        } else if (head) {
          await this.runOk(['restore', '--staged', '--worktree', '--', e.path], root);
        } else {
          await this.runOk(['rm', '--cached', '-r', '-f', '-q', '--', e.path], root);
          await fsp.rm(abs, { recursive: true, force: true });
        }
      }
    }
  }

  async discardAll(): Promise<void> {
    const root = await this.requireGitRoot();
    if (await this.hasHead(root)) await this.runOk(['reset', '--hard'], root);
    await this.runOk(['clean', '-fd'], root);
  }

  // ------------------------------------------------------------ worktrees
  private async worktreesAt(cwd: string): Promise<Array<ReturnType<typeof parseWorktreeList>[number]>> {
    const res = await this.run(['worktree', 'list', '--porcelain'], cwd);
    if (res.code !== 0) return [];
    return parseWorktreeList(res.stdout);
  }

  async listWorktrees(): Promise<Worktree[]> {
    const root = this.host.getRoot();
    if (!root) return [];
    const wts = await this.worktreesAt(root);
    return wts.map((w, i) => ({
      path: w.path,
      branch: w.branch,
      head: w.head,
      isMain: i === 0,
      isActive: samePath(w.path, root),
      locked: w.locked,
      prunable: w.prunable,
      managedByCuck: (w.branch ?? '').startsWith('cuck/'),
    }));
  }

  async createWorktree(opts: { name: string; baseRef?: string }): Promise<Worktree> {
    const root = await this.requireGitRoot();
    const slug = slugify(opts?.name ?? '');
    if (!slug) throw new Error('Nome del worktree non valido: usa lettere, numeri e trattini.');
    const baseRef = opts.baseRef?.trim() || 'HEAD';
    if (!/^[\w./@{}~^-]+$/.test(baseRef) || baseRef.startsWith('-')) throw new Error('Riferimento base non valido.');
    const wts = await this.worktreesAt(root);
    const main = wts[0]?.path ?? root;
    const target = path.join(path.dirname(main), `${path.basename(main)}.worktrees`, slug);
    if (fs.existsSync(target)) throw new Error(`Il percorso del worktree esiste già: ${target}`);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await this.runOk(['worktree', 'add', '-b', `cuck/${slug}`, target, baseRef], root, true);
    await this.host.setRoot(target);
    const list = await this.listWorktrees();
    const found = list.find((w) => samePath(w.path, target));
    if (!found) throw new Error('Worktree creato ma non trovato nell’elenco.');
    return found;
  }

  async switchWorktree(target: string): Promise<WorkspaceInfo> {
    const root = await this.requireGitRoot();
    const wts = await this.worktreesAt(root);
    const found = wts.find((w) => samePath(w.path, target));
    if (!found) throw new Error('Il percorso non è un worktree di questo repository.');
    await this.host.setRoot(found.path);
    return this.info(found.path);
  }

  async removeWorktree(target: string, opts: { deleteBranch: boolean }): Promise<void> {
    const root = await this.requireGitRoot();
    const wts = await this.worktreesAt(root);
    const idx = wts.findIndex((w) => samePath(w.path, target));
    if (idx < 0) throw new Error('Il percorso non è un worktree di questo repository.');
    if (idx === 0) throw new Error('Impossibile rimuovere la worktree principale.');
    const wt = wts[idx];
    const main = wts[0].path;
    if (samePath(wt.path, root)) await this.host.setRoot(main); // leave the worktree before deleting it
    await this.runOk(['worktree', 'remove', '--force', wt.path], main);
    if (opts?.deleteBranch && wt.branch && wt.branch.startsWith('cuck/')) {
      await this.runOk(['branch', '-D', wt.branch], main);
    }
  }

  async mergeWorktree(target: string, opts: { commitMessage?: string; removeAfter?: boolean } = {}): Promise<MergeResult> {
    const root = await this.requireGitRoot();
    const wts = await this.worktreesAt(root);
    const idx = wts.findIndex((w) => samePath(w.path, target));
    if (idx < 0) throw new Error('Il percorso non è un worktree di questo repository.');
    if (idx === 0) throw new Error('La worktree principale non può essere unita a se stessa.');
    const wt = wts[idx];
    const main = wts[0].path;
    const branch = wt.branch;
    if (!branch) throw new Error('Il worktree non ha un branch (HEAD scollegato): impossibile fare il merge.');

    const wtDirty = async () => (await this.runOk(['status', '--porcelain'], wt.path)).stdout.trim() !== '';
    if (await wtDirty()) {
      const msg = opts.commitMessage?.trim();
      if (msg) {
        await this.runOk(['add', '-A'], wt.path);
        await this.runOk(['commit', '-m', msg], wt.path, true);
      }
      if (await wtDirty()) throw new Error('Il worktree ha modifiche non committate: indica un messaggio di commit.');
    }

    const mainDirty = (await this.runOk(['status', '--porcelain', '--untracked-files=no'], main)).stdout.trim() !== '';
    if (mainDirty) throw new Error('La worktree principale ha modifiche non committate: pulisci prima di fare il merge.');
    const into = (await this.runOk(['symbolic-ref', '--short', '-q', 'HEAD'], main).catch(() => ({ stdout: '' }))).stdout.trim();
    if (!into) throw new Error('La worktree principale non è su un branch: impossibile fare il merge.');

    const merge = await this.run(['merge', '--no-ff', branch, '-m', `Merge ${branch}`], main, true);
    if (merge.code !== 0) {
      const conflicts = (await this.run(['diff', '--name-only', '--diff-filter=U'], main)).stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      await this.run(['merge', '--abort'], main);
      if (conflicts.length === 0) {
        throw new Error(`Errore git (merge): ${(merge.stderr || merge.stdout).trim().split(/\r?\n/).slice(-4).join('\n')}`);
      }
      return {
        ok: false,
        mergedBranch: branch,
        into,
        commit: null,
        conflicts,
        message: `Merge annullato: conflitti in ${conflicts.length} file.`,
      };
    }
    const commit = (await this.runOk(['rev-parse', '--short', 'HEAD'], main)).stdout.trim();
    if (opts.removeAfter) {
      await this.removeWorktree(wt.path, { deleteBranch: true });
      await this.host.setRoot(main);
    }
    return { ok: true, mergedBranch: branch, into, commit, conflicts: [], message: `Unito ${branch} in ${into}.` };
  }

  /** Short branch label for prompts/UI. */
  async branchLabel(): Promise<{ branch: string | null; isWorktree: boolean }> {
    const root = this.host.getRoot();
    if (!root) return { branch: null, isWorktree: false };
    const i = await this.info(root);
    return { branch: i.branch, isWorktree: i.isWorktree };
  }
}
