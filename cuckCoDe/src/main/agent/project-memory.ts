// Project memory (Claude-Code style): CUCK.md / AGENTS.md / CLAUDE.md in the workspace root, injected into the system prompt.
// Kept SHORT on purpose: the local model has ~32k context. Pure normalization + a tiny sync loader (one stat + one bounded read).
import fs from 'node:fs';
import path from 'node:path';

/** Exact file names, in precedence order; looked up in the workspace root only (no recursion). */
export const PROJECT_MEMORY_FILES: readonly string[] = ['CUCK.md', 'AGENTS.md', 'CLAUDE.md'];
/** Bytes read from disk at most. */
export const PROJECT_MEMORY_MAX_READ_BYTES = 64 * 1024;
/** Characters injected into the prompt at most (marker included). */
export const PROJECT_MEMORY_MAX_CHARS = 3000;
export const PROJECT_MEMORY_TRUNCATED = '[… troncato]';

export interface ProjectMemory {
  /** File name actually loaded (e.g. `CUCK.md`). */
  file: string;
  /** Normalized, capped text. */
  text: string;
  /** `file:size:mtimeMs` — changes whenever the file is edited. */
  signature: string;
}

/** Strips BOM/CR/trailing blanks, collapses runs of blank lines, trims and caps at `maxChars` (marker included). */
export function normalizeProjectMemory(raw: string, maxChars = PROJECT_MEMORY_MAX_CHARS): string {
  const text = raw
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - PROJECT_MEMORY_TRUNCATED.length - 1);
  return `${text.slice(0, keep).trimEnd()}\n${PROJECT_MEMORY_TRUNCATED}`;
}

/** First existing non-empty memory file in `root` (CUCK.md > AGENTS.md > CLAUDE.md), or null (none / unreadable). */
export function loadProjectMemory(root: string | null | undefined): ProjectMemory | null {
  if (!root) return null;
  for (const file of PROJECT_MEMORY_FILES) {
    const full = path.join(root, file);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      const fd = fs.openSync(full, 'r');
      let raw: string;
      try {
        const buf = Buffer.alloc(Math.min(st.size, PROJECT_MEMORY_MAX_READ_BYTES));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        raw = buf.subarray(0, n).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      const text = normalizeProjectMemory(raw);
      if (!text) continue;
      return { file, text, signature: `${file}:${st.size}:${st.mtimeMs}` };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null; // exists but cannot be read: no memory rather than a wrong one
    }
  }
  return null;
}
