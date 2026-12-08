// Helper condivisi dai test /communication: client WebSocket grezzo (net), mock llama, fixture.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const TEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwI2geupXFtSKHcPueeH/WHSl2IpFEqaqKfJ8Dr/5KOgU5EuORDXCagtPI9XLJ63bQWlW+9PLZJ0sRTTpc6GhzuOwLHLM7+V0FIr/NKDg36JPSxUjI4KW9raG5za18MaLvSflNul55hgQMnQrzd9aaOjC2JVTUlt50dchvI4rDQ5tMrt/GG223TjthWTtNpSopKydMLF50Z2yuK67ck0nztiSwdt1e1GMAZoAd2/BrKiiaWFPa65INy4ZQzA4PDRLSJ6bWTutLCJgL7T8liB9mArDxcqZXoPyqoDOOiCPqmdPN1nraX359o5oLtVX7Lr8iMFhfqAoGeHMUKva62prZwIDAQAB';
export const TEST_EXTENSION_ID = 'fablaanljdmbalbpcgdidkhkapkgmced';
export const TEST_EXTENSION_ORIGIN = `chrome-extension://${TEST_EXTENSION_ID}`;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 5000, interval = 15, label = 'condizione' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`timeout in attesa di: ${label}`);
    await sleep(interval);
  }
}

export function mkTmp(prefix = 'qwen4-comm-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------- fixture ----------

export function makeFixtures(root) {
  const adaptersDir = path.join(root, 'adapters');
  const dashboardDir = path.join(root, 'dashboard');
  const workspace = path.join(root, 'workspace');
  const sessionsDir = path.join(root, 'sessions');
  for (const d of [adaptersDir, dashboardDir, workspace]) fs.mkdirSync(d, { recursive: true });
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ manifest_version: 3, name: 'fixture', key: TEST_PUBLIC_KEY }));
  fs.writeFileSync(
    path.join(adaptersDir, 'deepseek.json'),
    JSON.stringify({
      id: 'deepseek', label: 'DeepSeek', url: 'https://chat.deepseek.com/', default: true, group: 'web',
      matches: ['https://chat.deepseek.com/*'],
      completion: { quietMs: 2500, quietMsDeepThink: 8000, timeoutMs: 240000, timeoutMsDeepThink: 900000 },
      errorPatterns: { busy: ['The server is busy', '服务器繁忙'] },
    })
  );
  fs.writeFileSync(path.join(adaptersDir, 'gemini.json'), JSON.stringify({ id: 'gemini', label: 'Gemini', url: 'https://gemini.google.com/app', group: 'google', matches: ['https://gemini.google.com/*'] }));
  fs.writeFileSync(path.join(adaptersDir, 'universal.json'), JSON.stringify({ id: 'universal', label: 'Personalizzato', selectors: {} }));
  fs.writeFileSync(path.join(adaptersDir, 'broken.json'), '{ not json');
  fs.writeFileSync(path.join(dashboardDir, 'index.html'), '<!doctype html><meta name="qwen4-comm-token" content="__QWEN4_COMM_TOKEN__"><title>fixture</title>');
  fs.writeFileSync(path.join(dashboardDir, 'app.js'), '// app');
  fs.writeFileSync(path.join(dashboardDir, 'style.css'), '/* css */');
  fs.writeFileSync(path.join(dashboardDir, 'secret.txt'), 'non servire');
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.2.3', type: 'module', scripts: { test: 'node --test' }, dependencies: { left: '1' } }));
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Demo\nProgetto di prova.\n');
  return { adaptersDir, dashboardDir, workspace, sessionsDir, manifestPath };
}

// ---------- client WebSocket grezzo ----------

export function encodeClientFrame(opcode, payload = Buffer.alloc(0), { mask = true, fin = true, lengthOverride } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = lengthOverride ?? data.length;
  const first = (fin ? 0x80 : 0) | opcode;
  const maskBit = mask ? 0x80 : 0;
  let header;
  if (len < 126) header = Buffer.from([first, maskBit | len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = first;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ key[i % 4];
  return Buffer.concat([header, key, masked]);
}

export function wsConnect({ port, origin, host, pathName = '/communication/ws', omitOrigin = false }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const client = { socket, status: 0, headers: {}, frames: [], msgs: [], closeCode: null, closed: false, rest: '' };
    let buf = Buffer.alloc(0);
    let handshaken = false;
    const key = crypto.randomBytes(16).toString('base64');

    const parseFrames = () => {
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        const frame = { opcode, payload };
        client.frames.push(frame);
        if (opcode === 1) {
          try { client.msgs.push(JSON.parse(payload.toString('utf8'))); } catch { /* non JSON */ }
        } else if (opcode === 8) {
          client.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        }
      }
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaken) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.subarray(0, end).toString('utf8').split('\r\n');
        client.status = Number(head[0].split(' ')[1]);
        for (const line of head.slice(1)) {
          const i = line.indexOf(':');
          client.headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
        }
        buf = buf.subarray(end + 4);
        handshaken = true;
        client.rest = '';
        resolve(client);
      }
      if (handshaken && client.status === 101) parseFrames();
      else if (handshaken) client.rest += chunk.toString('utf8');
    });
    socket.on('close', () => { client.closed = true; });
    socket.on('error', (err) => { client.closed = true; if (!handshaken) reject(err); });

    const lines = [
      `GET ${pathName} HTTP/1.1`,
      `Host: ${host ?? `127.0.0.1:${port}`}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    if (!omitOrigin) lines.push(`Origin: ${origin ?? `http://127.0.0.1:${port}`}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    client.expectedAccept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    client.send = (obj) => socket.write(encodeClientFrame(1, Buffer.from(JSON.stringify(obj))));
    client.sendHello = (role, token) =>
      client.send({ v: 1, type: 'hello', id: crypto.randomUUID(), ts: Date.now(), payload: { role, token, version: '1.0.0' } });
    client.sendMsg = (type, payload, extra = {}) => client.send({ v: 1, type, id: crypto.randomUUID(), ts: Date.now(), payload, ...extra });
    client.sendFrame = (opcode, payload, opts) => socket.write(encodeClientFrame(opcode, payload, opts));
    client.waitMsg = (pred, timeout = 4000) =>
      waitFor(() => client.msgs.find(pred), { timeout, label: 'messaggio WS' });
    client.ofType = (type) => client.msgs.filter((m) => m.type === type);
    client.waitClose = async (timeout = 4000) => {
      await waitFor(() => client.closed, { timeout, label: 'chiusura socket' });
      return client.closeCode;
    };
    client.destroy = () => socket.destroy();
  });
}

// ---------- mock llama ----------

export async function startMockLlama(handlers = {}) {
  const calls = [];
  const kindOf = (body) => {
    const sys = String(body.messages?.[0]?.content || '');
    if (sys.includes('Sei il Giudice')) return 'judge';
    if (sys.includes('devi sintetizzare')) return 'synthesis';
    return 'speaker';
  };
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignora */ }
    const kind = kindOf(body);
    const call = { kind, body, headers: req.headers, index: calls.filter((c) => c.kind === kind).length };
    calls.push(call);
    let content;
    const handler = handlers[kind];
    if (typeof handler === 'function') content = await handler(call, calls);
    else if (kind === 'judge') content = JSON.stringify({ status: 'ON_TRACK', confidence: 0.8, critique: ['Piano plausibile'], verdict_for_web_ai: 'Prosegui con i dettagli.', next_step_for_local: 'Chiedi i casi limite.' });
    else if (kind === 'synthesis') content = '## Decisione\nUsare una Map.\n\n## Piano finale\n1. Implementa (da verificare: node --test).\n\n## Verifiche richieste a QWEN4 CODE\nEsegui i test.\n\n## Questioni aperte\nNessuna.\n\n## Alternative scartate\nLista collegata.';
    else content = 'STANCE: PARTIAL\nProponi una cache LRU basata su Map e indica i limiti.';
    if (content === '__HTTP_500__') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    calls,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

// ---------- richieste HTTP con header arbitrari ----------

export function rawRequest({ port, method = 'GET', path: p = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
