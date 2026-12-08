// Resumable parallel downloader.
// Usage: node fast-resume-download.mjs <url> <dest> [concurrency]
// Downloads into <dest>.part with sidecar <dest>.part.json ({ url, total, chunkSize, done: [chunkIndex...] }),
// then renames to <dest> when complete. Falls back to a single sequential download if Range is unsupported.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_CHUNK_SIZE = 32 * 1024 * 1024; // 32 MiB per chunk

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeSidecar(path, data) {
  const tmp = `${path}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, path);
}

function loadSidecar(path, url, total, chunkSize) {
  try {
    const s = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (s && s.url === url && s.total === total && s.chunkSize === chunkSize && Array.isArray(s.done)) return s;
  } catch { /* missing or corrupt: start fresh */ }
  return null;
}

function cleanup(...paths) {
  for (const p of paths) { try { fs.rmSync(p, { force: true }); } catch { /* ignore */ } }
}

/**
 * @param {string} url
 * @param {string} dest
 * @param {{concurrency?:number, chunkSize?:number, retries?:number, retryDelayMs?:number,
 *          log?:(s:string)=>void, onProgress?:(bytes:number,total:number)=>void,
 *          reportIntervalMs?:number}} [opts]
 * @returns {Promise<{total:number, resumedChunks:number, ranged:boolean}>}
 */
export async function download(url, dest, opts = {}) {
  const concurrency = Math.max(1, Math.min(12, Number(opts.concurrency || 8)));
  const chunkSize = opts.chunkSize || DEFAULT_CHUNK_SIZE;
  const retries = opts.retries || 5;
  const retryDelayMs = opts.retryDelayMs ?? 1500;
  const log = opts.log || console.log;
  const part = `${dest}.part`;
  const sidecarPath = `${part}.json`;

  const head = await fetch(url, { method: 'HEAD', redirect: 'follow' });
  if (!head.ok) throw new Error(`HEAD failed: ${head.status}`);
  const total = Number(head.headers.get('content-length') || 0);
  if (!total) throw new Error('Missing content-length');
  const ranged = /bytes/i.test(head.headers.get('accept-ranges') || '');

  if (fs.existsSync(dest) && fs.statSync(dest).size === total) {
    log(`Already complete (${(total / 1e9).toFixed(2)} GB)`);
    cleanup(part, sidecarPath);
    return { total, resumedChunks: 0, ranged };
  }

  const startedAt = Date.now();
  const mkReporter = (getBytes, base) => setInterval(() => {
    const bytes = getBytes();
    const elapsed = Math.max(1, (Date.now() - startedAt) / 1000);
    const mbps = Math.max(0, bytes - base) / elapsed / (1024 * 1024);
    const remSec = mbps > 0.05 ? Math.round((total - bytes) / (mbps * 1024 * 1024)) : 0;
    log(`[${((bytes / total) * 100).toFixed(1)}%] ${(bytes / 1024 ** 3).toFixed(2)} / ${(total / 1024 ** 3).toFixed(2)} GiB | ${mbps.toFixed(1)} MB/s | ETA ${remSec}s`);
  }, opts.reportIntervalMs ?? 10000);

  // ---- Fallback: sequential download, no resume ----
  if (!ranged) {
    log('Server does not advertise Range support: sequential download.');
    cleanup(part, sidecarPath);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`GET failed: ${res.status}`);
    const fh = fs.openSync(part, 'w');
    let written = 0;
    const reporter = mkReporter(() => written, 0);
    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        fs.writeSync(fh, value);
        written += value.length;
        opts.onProgress?.(Math.min(written, total), total);
      }
    } finally {
      clearInterval(reporter);
      fs.closeSync(fh);
    }
    if (fs.statSync(part).size !== total) throw new Error(`Size mismatch: ${fs.statSync(part).size} != ${total}`);
    fs.renameSync(part, dest);
    log(`DONE: ${dest} (${(total / 1024 ** 3).toFixed(2)} GiB)`);
    return { total, resumedChunks: 0, ranged: false };
  }

  // ---- Ranged, resumable ----
  const chunkCount = Math.ceil(total / chunkSize);
  let sidecar = fs.existsSync(part) ? loadSidecar(sidecarPath, url, total, chunkSize) : null;
  if (!sidecar) {
    cleanup(part, sidecarPath);
    sidecar = { url, total, chunkSize, done: [] };
    const f = fs.openSync(part, 'w');
    fs.ftruncateSync(f, total); // preallocate only for a fresh .part
    fs.closeSync(f);
    writeSidecar(sidecarPath, sidecar);
  }
  const done = new Set(sidecar.done.filter((i) => Number.isInteger(i) && i >= 0 && i < chunkCount));
  const resumedChunks = done.size;
  const chunkLen = (i) => Math.min(total, (i + 1) * chunkSize) - i * chunkSize;

  let completedBytes = 0;
  for (const i of done) completedBytes += chunkLen(i);
  const baseBytes = completedBytes;
  const inflight = new Map(); // chunkIndex -> bytes received in current attempt
  const progress = () => {
    let n = completedBytes;
    for (const v of inflight.values()) n += v;
    return Math.min(n, total);
  };

  if (resumedChunks) log(`Resuming: ${resumedChunks}/${chunkCount} chunks already done (${concurrency} streams)...`);
  else log(`Downloading ${(total / 1024 ** 3).toFixed(2)} GiB (${concurrency} streams)...`);

  const pending = [];
  for (let i = 0; i < chunkCount; i++) if (!done.has(i)) pending.push(i);

  const fh = fs.openSync(part, 'r+');
  const reporter = mkReporter(progress, baseBytes);

  async function downloadChunk(i) {
    const start = i * chunkSize;
    const end = start + chunkLen(i) - 1;
    for (let attempt = 1; attempt <= retries; attempt++) {
      inflight.set(i, 0); // a retry discards the partial progress of the failed attempt
      try {
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, redirect: 'follow' });
        if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        let offset = start;
        while (true) {
          const { done: fin, value } = await reader.read();
          if (fin) break;
          if (offset + value.length > end + 1) throw new Error('Overlong chunk');
          fs.writeSync(fh, value, 0, value.length, offset);
          offset += value.length;
          inflight.set(i, offset - start);
          opts.onProgress?.(progress(), total);
        }
        if (offset !== end + 1) throw new Error(`Short read: ${offset - start} vs ${end - start + 1}`);
        inflight.delete(i);
        completedBytes += end - start + 1;
        done.add(i);
        sidecar.done = [...done].sort((a, b) => a - b);
        writeSidecar(sidecarPath, sidecar);
        return;
      } catch (err) {
        inflight.delete(i);
        if (attempt === retries) throw err;
        await sleep(attempt * retryDelayMs);
      }
    }
  }

  try {
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (next < pending.length) await downloadChunk(pending[next++]);
    });
    await Promise.all(workers);
    fs.fsyncSync(fh);
  } finally {
    clearInterval(reporter);
    fs.closeSync(fh);
  }

  const size = fs.statSync(part).size;
  if (done.size !== chunkCount || size !== total) throw new Error(`Size mismatch: ${size} != ${total}`);
  fs.renameSync(part, dest);
  cleanup(sidecarPath);
  log(`DONE: ${dest} (${(total / 1024 ** 3).toFixed(2)} GiB)`);
  return { total, resumedChunks, ranged: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, dest, concArg] = process.argv.slice(2);
  if (!url || !dest) {
    console.error('Usage: node fast-resume-download.mjs <url> <dest> [concurrency]');
    process.exit(1);
  }
  download(url, dest, { concurrency: Number(concArg || 8) }).catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
