import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { download } from '../fast-resume-download.mjs';

const SIZE = 3 * 1024 * 1024 + 12345;
const CHUNK = 512 * 1024;
const data = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const quiet = { log() {}, retryDelayMs: 1, chunkSize: CHUNK, reportIntervalMs: 1e9 };

function serve({ body = data, ranges = true, failRange } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const h = { 'Content-Length': body.length };
    if (ranges) h['Accept-Ranges'] = 'bytes';
    if (req.method === 'HEAD') { res.writeHead(200, h); return res.end(); }
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
    if (!m || !ranges) { res.writeHead(200, h); return res.end(body); }
    const s = +m[1], e = +m[2];
    hits.push(s);
    const n = failRange ? failRange(s, hits) : 'ok';
    if (n === 'http') { res.writeHead(500); return res.end(); }
    res.writeHead(206, { 'Content-Length': e - s + 1, 'Content-Range': `bytes ${s}-${e}/${body.length}` });
    if (n === 'partial') { res.write(body.subarray(s, s + 1000)); return res.destroy(); }
    res.end(body.subarray(s, e + 1));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () =>
    r({ server, hits, url: `http://127.0.0.1:${server.address().port}/f.bin` })));
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-dl-'));

test('full download matches sha256, no leftovers', async () => {
  const { server, url } = await serve();
  const dir = tmpDir(), dest = path.join(dir, 'f.bin');
  try {
    await download(url, dest, { ...quiet, concurrency: 3 });
    assert.equal(sha(fs.readFileSync(dest)), sha(data));
    assert.ok(!fs.existsSync(dest + '.part') && !fs.existsSync(dest + '.part.json'));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('interrupted download resumes from sidecar', async () => {
  const dir = tmpDir(), dest = path.join(dir, 'f.bin');
  let broken = true;
  const srv = await serve({ failRange: (s) => (broken && s >= 3 * CHUNK ? 'http' : 'ok') });
  try {
    await assert.rejects(download(srv.url, dest, { ...quiet, concurrency: 1, retries: 2 }));
    const sc = JSON.parse(fs.readFileSync(dest + '.part.json', 'utf8'));
    assert.deepEqual(sc.done, [0, 1, 2]);
    assert.ok(!fs.existsSync(dest));
    broken = false;
    srv.hits.length = 0;
    const r = await download(srv.url, dest, { ...quiet, concurrency: 2 });
    assert.equal(r.resumedChunks, 3);
    assert.ok(!srv.hits.some((s) => s < 3 * CHUNK), 'completed chunks not refetched');
    assert.equal(sha(fs.readFileSync(dest)), sha(data));
    assert.ok(!fs.existsSync(dest + '.part') && !fs.existsSync(dest + '.part.json'));
  } finally { srv.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retried chunk never inflates progress beyond total', async () => {
  let failedOnce = false;
  const { server, url } = await serve({
    failRange: (s) => (s === 2 * CHUNK && !failedOnce ? ((failedOnce = true), 'partial') : 'ok'),
  });
  const dir = tmpDir(), dest = path.join(dir, 'f.bin');
  let max = 0;
  try {
    await download(url, dest, { ...quiet, concurrency: 2, onProgress: (b) => { max = Math.max(max, b); } });
    assert.ok(failedOnce);
    assert.ok(max <= SIZE, `progress ${max} > ${SIZE}`);
    assert.equal(sha(fs.readFileSync(dest)), sha(data));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sidecar mismatch (different total) restarts cleanly', async () => {
  const dir = tmpDir(), dest = path.join(dir, 'f.bin');
  fs.writeFileSync(dest + '.part', Buffer.alloc(1000, 7));
  const { server, url } = await serve();
  fs.writeFileSync(dest + '.part.json', JSON.stringify({ url, total: SIZE + 1, chunkSize: CHUNK, done: [0, 1, 2, 3] }));
  try {
    const r = await download(url, dest, { ...quiet, concurrency: 2 });
    assert.equal(r.resumedChunks, 0);
    assert.equal(sha(fs.readFileSync(dest)), sha(data));
    assert.ok(!fs.existsSync(dest + '.part.json'));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no Range support falls back to sequential download', async () => {
  const { server, url } = await serve({ ranges: false });
  const dir = tmpDir(), dest = path.join(dir, 'f.bin');
  try {
    const r = await download(url, dest, quiet);
    assert.equal(r.ranged, false);
    assert.equal(sha(fs.readFileSync(dest)), sha(data));
    assert.ok(!fs.existsSync(dest + '.part'));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
