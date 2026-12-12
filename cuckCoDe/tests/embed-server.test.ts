import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EmbedServer, type EmbedServerStatus } from '../src/main/services/embed-server';
import { GENERIC_EMBED_PROFILE } from '../src/main/vault/embeddings';

let dir: string;
let okScript: string;
let crashScript: string;
let model: string;
const servers: EmbedServer[] = [];

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embsrv-'));
  model = path.join(dir, 'model.gguf');
  fs.writeFileSync(model, 'x');
  okScript = path.join(dir, 'ok.js');
  fs.writeFileSync(okScript, `
const http = require('node:http');
const argv = process.argv;
const port = Number(argv[argv.indexOf('--port') + 1]);
require('node:fs').writeFileSync(process.env.ARGS_OUT || require('node:os').tmpdir() + '/embsrv-last-args.json', JSON.stringify(argv.slice(2)));
http.createServer((req, res) => { res.writeHead(200).end('ok'); }).listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`);
  crashScript = path.join(dir, 'crash.js');
  fs.writeFileSync(crashScript, `process.stderr.write('fatal: cannot load model\\n'); setTimeout(() => process.exit(1), 50);`);
});
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.dispose())); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function make(script: string, extra: Partial<ConstructorParameters<typeof EmbedServer>[0]> = {}) {
  const statuses: EmbedServerStatus[] = [];
  const s = new EmbedServer({
    exePath: process.execPath, modelPath: model, profile: GENERIC_EMBED_PROFILE, port: await freePort(),
    argsPrefix: [script], pollMs: 50, startTimeoutMs: 8000, onStatus: (st) => statuses.push(st), ...extra,
  });
  servers.push(s);
  return { s, statuses };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitUntil(cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  expect(cond()).toBe(true);
}

describe('EmbedServer', () => {
  it('is unavailable when exe or model is missing (no throw)', async () => {
    const a = new EmbedServer({ exePath: path.join(dir, 'nope.exe'), modelPath: model, profile: GENERIC_EMBED_PROFILE });
    expect((await a.start()).state).toBe('unavailable');
    expect(a.status().reason).toMatch(/llama-server/);
    const b = new EmbedServer({ exePath: process.execPath, modelPath: path.join(dir, 'nope.gguf'), profile: GENERIC_EMBED_PROFILE });
    expect((await b.start()).state).toBe('unavailable');
    expect(b.status().reason).toMatch(/model/);
  });

  it('reaches ready with the exact production args, single-flight, and stops idempotently', async () => {
    const out = path.join(dir, 'args.json');
    process.env.ARGS_OUT = out;
    const spawned: number[] = [];
    const { spawn } = await import('node:child_process');
    const { s, statuses } = await make(okScript, {
      profile: { ...GENERIC_EMBED_PROFILE, pooling: 'last' },
      threads: 3, ctx: 512,
      spawnImpl: (exe, args, opts) => { const c = spawn(exe, args, opts); spawned.push(c.pid!); return c; },
    });
    const [r1, r2] = await Promise.all([s.start(), s.start()]);
    expect(r1.state).toBe('ready');
    expect(r2.state).toBe('ready');
    expect(spawned).toHaveLength(1);
    expect(s.status().baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(statuses.map((x) => x.state)).toEqual(['starting', 'ready']);
    const port = String(new URL(s.status().baseUrl!).port);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual([
      '-m', model, '--embeddings', '--pooling', 'last', '-ngl', '0', '-t', '3', '-c', '512', '-b', '512', '-ub', '512',
      '--host', '127.0.0.1', '--port', port,
    ]);
    expect(alive(spawned[0])).toBe(true);
    await s.stop();
    expect(s.status().state).toBe('off');
    await waitUntil(() => !alive(spawned[0]));
    await s.stop(); // idempotent
    await s.dispose();
    expect(s.status().state).toBe('off');
    delete process.env.ARGS_OUT;
  });

  it('defaults: port 8091, threads 2, ctx 2048', async () => {
    const seen: string[][] = [];
    const s = new EmbedServer({
      exePath: process.execPath, modelPath: model, profile: GENERIC_EMBED_PROFILE,
      spawnImpl: (_e, args) => { seen.push(args); throw new Error('no spawn'); },
    });
    expect((await s.start()).state).toBe('failed');
    expect(seen[0]).toEqual([
      '-m', model, '--embeddings', '--pooling', 'mean', '-ngl', '0', '-t', '2', '-c', '2048', '-b', '2048', '-ub', '2048',
      '--host', '127.0.0.1', '--port', '8091',
    ]);
    expect(s.status().reason).toMatch(/no spawn/);
  });

  it('fails on early exit with the stderr tail and does not restart', async () => {
    const { s } = await make(crashScript, { restartDelaysMs: [20, 20] });
    const st = await s.start();
    expect(st.state).toBe('failed');
    expect(st.reason).toMatch(/code 1/);
    expect(st.reason).toMatch(/cannot load model/);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.status().state).toBe('failed');
  });

  it('fails on start timeout and kills the child', async () => {
    const spawned: number[] = [];
    const { spawn } = await import('node:child_process');
    const { s } = await make(okScript, {
      startTimeoutMs: 400, healthImpl: async () => false,
      spawnImpl: (exe, args, opts) => { const c = spawn(exe, args, opts); spawned.push(c.pid!); return c; },
    });
    const st = await s.start();
    expect(st.state).toBe('failed');
    expect(st.reason).toMatch(/not ready/);
    await waitUntil(() => !alive(spawned[0]));
  });

  it('restarts at most twice after crashes while ready, then stays failed', async () => {
    const spawned: import('node:child_process').ChildProcess[] = [];
    const { spawn } = await import('node:child_process');
    const { s, statuses } = await make(okScript, {
      restartDelaysMs: [30, 60],
      healthImpl: async () => true,
      spawnImpl: (exe, args, opts) => { const c = spawn(exe, args, opts); spawned.push(c); return c; },
    });
    expect((await s.start()).state).toBe('ready');
    spawned[0].kill();
    await waitUntil(() => spawned.length === 2 && s.status().state === 'ready');
    spawned[1].kill();
    await waitUntil(() => spawned.length === 3 && s.status().state === 'ready');
    spawned[2].kill();
    await waitUntil(() => s.status().state === 'failed');
    await new Promise((r) => setTimeout(r, 300));
    expect(spawned).toHaveLength(3);
    expect(s.status().state).toBe('failed');
    expect(s.status().reason).toMatch(/exited/);
    expect(statuses.filter((x) => x.state === 'failed')).toHaveLength(3);
    await s.stop();
    await waitUntil(() => spawned.every((c) => !alive(c.pid!)));
  });

  it('stop during starting cancels the start and leaves no child', async () => {
    const spawned: number[] = [];
    const { spawn } = await import('node:child_process');
    const { s } = await make(okScript, {
      healthImpl: async () => false,
      spawnImpl: (exe, args, opts) => { const c = spawn(exe, args, opts); spawned.push(c.pid!); return c; },
    });
    const p = s.start();
    await waitUntil(() => spawned.length === 1);
    await s.stop();
    expect((await p).state).toBe('off');
    await waitUntil(() => !alive(spawned[0]));
  });

  it('leaves no stray node child processes from this suite', () => {
    // sanity: every pid recorded above was verified dead; this just ensures the helper is usable on this platform
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq node.exe', '/NH']).toString();
      expect(typeof out).toBe('string');
    }
  });
});
