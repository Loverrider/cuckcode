// Crash-safe file writes (shared by goal reports and the Vault memory notes).
import fs from 'node:fs/promises';

/** Writes `data` and flushes it to the disk before returning (an unflushed file can read back as zeros after a power loss). */
export async function writeFlushed(file: string, data: string, flag: 'w' | 'wx'): Promise<void> {
  const fh = await fs.open(file, flag);
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Crash-safe replace: temp file + fsync + rename, so the target is either the old or the new full content, never half/zeros. */
export async function writeFileDurable(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFlushed(tmp, data, 'w');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
