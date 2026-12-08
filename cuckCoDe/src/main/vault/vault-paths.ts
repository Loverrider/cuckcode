// Vault path rules (pure, electron-free). Golden rule: manual notes are READ-ONLY; the only writable area is
// <vault>/_cuckCoDe/**.md and nothing is ever overwritten (collisions get a -2, -3 ... suffix; Sessions archives are append-only).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isInside, realpathDeepest, resolveInside, SecurityError } from '../agent/security';

export const WRITE_DIR = '_cuckCoDe';
export const LESSON_DIRS = ['Fixes', 'Decisions', 'Sessions', 'Goals'] as const;
export type LessonDir = (typeof LESSON_DIRS)[number];

/** Read-side resolution: same rules as resolveInside (no traversal/UNC/devices, realpath anti-symlink). */
export function resolveInVault(root: string, rel: string): string {
  return resolveInside(root, rel);
}

/** Vault-relative forward-slash path of `abs`, or null if outside. */
export function vaultRelative(root: string, abs: string): string | null {
  const r = path.resolve(root);
  const t = path.resolve(abs);
  if (!isInside(r, t)) return null;
  return path.relative(r, t).split(path.sep).join('/');
}

/** true for `_cuckCoDe/...` (case-insensitive on Windows is irrelevant here: we always generate the exact casing). */
export function isInWriteDir(rel: string): boolean {
  const n = rel.replace(/\\/g, '/');
  return n === WRITE_DIR || n.startsWith(`${WRITE_DIR}/`);
}

/**
 * Throws unless `abs` is a `.md` file below `<root>/_cuckCoDe/` (after realpath resolution, so a junction
 * `_cuckCoDe -> elsewhere` cannot be used to escape). Returns the vault-relative path.
 */
export function assertVaultWritable(root: string, abs: string): string {
  const resolved = resolveInVaultWrite(root, abs);
  const rel = vaultRelative(root, resolved);
  if (!rel || !isInWriteDir(rel) || rel === WRITE_DIR) {
    throw new SecurityError(`Scrittura nel vault vietata fuori da ${WRITE_DIR}/: ${abs}`);
  }
  if (!rel.endsWith('.md')) throw new SecurityError('Nel vault si possono scrivere solo file .md.');
  if (rel.split('/').some((s) => s === '..' || s === '' || s.startsWith('.'))) {
    throw new SecurityError('Percorso di scrittura non valido nel vault.');
  }
  const realRoot = realpathDeepest(path.resolve(root));
  const realWrite = path.join(realRoot, WRITE_DIR);
  if (!isInside(realWrite, realpathDeepest(resolved))) {
    throw new SecurityError(`Scrittura nel vault vietata: ${WRITE_DIR}/ punta fuori dalla cartella prevista.`);
  }
  return rel;
}

function resolveInVaultWrite(root: string, abs: string): string {
  if (typeof abs !== 'string' || abs.trim() === '') throw new SecurityError('Percorso vuoto o non valido.');
  return resolveInside(root, abs, { write: true });
}

export function slugify(title: string, max = 60): string {
  const s = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return s || 'nota';
}

/**
 * Creates `<root>/_cuckCoDe/<dir>/<baseName>.md` exclusively (never overwrites: -2, -3 ... suffix).
 * Returns the vault-relative path actually written.
 */
export async function writeNewNote(root: string, dir: LessonDir, baseName: string, content: string): Promise<string> {
  if (!(LESSON_DIRS as readonly string[]).includes(dir)) throw new SecurityError(`Categoria non valida: ${dir}`);
  const safeBase = baseName.replace(/\.md$/i, '').replace(/[\\/:*?"<>|\0]/g, '-').replace(/^\.+/, '').slice(0, 100) || 'nota';
  const relDir = `${WRITE_DIR}/${dir}`;
  for (let n = 1; n < 1000; n++) {
    const rel = `${relDir}/${safeBase}${n === 1 ? '' : `-${n}`}.md`;
    const abs = path.join(path.resolve(root), ...rel.split('/'));
    assertVaultWritable(root, abs);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    assertVaultWritable(root, abs); // re-check after the directory exists (realpath is now exact)
    try {
      const handle = await fsp.open(abs, 'wx');
      try {
        await handle.writeFile(content, 'utf8');
      } finally {
        await handle.close();
      }
      return rel;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('Impossibile trovare un nome file libero nel vault.');
}

/** Appends to a Sessions archive (`_cuckCoDe/Sessions/<name>.md`), creating it if missing. The ONLY append-able area. */
export async function appendSessionArchive(root: string, fileName: string, text: string): Promise<string> {
  const safe = fileName.replace(/\.md$/i, '').replace(/[\\/:*?"<>|\0]/g, '-').replace(/^\.+/, '').slice(0, 100) || 'sessione';
  const rel = `${WRITE_DIR}/Sessions/${safe}.md`;
  const abs = path.join(path.resolve(root), ...rel.split('/'));
  assertVaultWritable(root, abs);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  assertVaultWritable(root, abs);
  await fsp.appendFile(abs, text, 'utf8');
  return rel;
}

/** Number of existing `### Turno ` headings in a session archive (0 when missing). */
export function countArchivedTurns(root: string, rel: string): number {
  try {
    const abs = resolveInVault(root, rel);
    return (fs.readFileSync(abs, 'utf8').match(/^### Turno \d+/gm) ?? []).length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- context-script approval
/** Canonical key of a vault folder for the approved-scripts list: absolute realpath (case-folded on win32). null when it cannot be resolved. */
export function vaultApprovalKey(dir: string): string | null {
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0')) return null;
  try {
    const real = fs.realpathSync.native(path.resolve(dir));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

/** true when the realpath of `dir` is in `approved` (entries are compared through the same normalization). */
export function isVaultApproved(dir: string, approved: readonly string[] | undefined): boolean {
  const key = vaultApprovalKey(dir);
  if (!key || !approved) return false;
  const fold = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x);
  return approved.some((a) => typeof a === 'string' && fold(a) === key);
}
