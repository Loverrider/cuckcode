// "Apri in Obsidian": validates a note path against the ACTIVE vault and builds the obsidian:// URL (electron-free; the opener is injected).
import fs from 'node:fs';
import path from 'node:path';
import { SecurityError } from '../agent/security';
import { resolveInVault } from './vault-paths';

/** Absolute path of an existing .md/.canvas note inside `root` (vault-relative or absolute input). Throws a clear error otherwise. */
export function resolveObsidianNote(root: string | null, input: string): string {
  if (!root) throw new Error('Nessun vault attivo: collega un vault per aprire le note in Obsidian.');
  if (typeof input !== 'string' || input.trim() === '' || input.includes('\0')) throw new Error('Percorso della nota non valido.');
  let abs: string;
  try {
    abs = resolveInVault(root, input);
  } catch (err) {
    if (err instanceof SecurityError) throw new Error(`Percorso non consentito: la nota deve trovarsi dentro il vault attivo (${err.message}).`);
    throw err;
  }
  if (!/\.(md|canvas)$/i.test(abs)) throw new Error('Si possono aprire in Obsidian solo note .md o .canvas.');
  let isFile = false;
  try {
    isFile = fs.statSync(abs).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new Error(`Nota non trovata nel vault: ${path.relative(root, abs).split(path.sep).join('/')}`);
  return abs;
}

export function obsidianOpenUrl(abs: string): string {
  return `obsidian://open?path=${encodeURIComponent(abs)}`;
}

/** Opens the note in Obsidian through `openExternal` (electron `shell.openExternal`). */
export async function openInObsidian(root: string | null, input: string, openExternal: (url: string) => Promise<void> | void): Promise<void> {
  await openExternal(obsidianOpenUrl(resolveObsidianNote(root, input)));
}
