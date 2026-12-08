import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveWorkspacePath,
  isPrivateIp,
  validatePublicUrl,
  runWebSearch,
  runWebFetch,
  executePortalTool,
  getPortalToolSchemas,
  createPortalServer,
  decodeEntities,
  validateWorkspaceDirectory,
} from './server.mjs';
import { makeFixtures, mkTmp, rawRequest, TEST_EXTENSION_ORIGIN } from './communication/test/_helpers.mjs';

test('SSRF guard blocca localhost/IP privati (IPv4 e IPv6) ma consente IPv4/IPv6 pubblici', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('10.0.0.1'), true);
  assert.equal(isPrivateIp('100.64.0.1'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('::'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('fd12:3456::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:192.168.0.1'), true);

  // Public IPv4 & IPv6 must be allowed (regression: public AAAA records were previously blocked)
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('2606:2800:21f:cb07:6820:80da:af6b:8b2c'), false);
  assert.equal(isPrivateIp('2a00:1450:4002:400::200e'), false);
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);

  await assert.rejects(() => validatePublicUrl('http://127.0.0.1:8080/health'));
  await assert.rejects(() => validatePublicUrl('http://[::1]:8080/health'));
  await assert.rejects(() => validatePublicUrl('http://localhost:3000'));
  await assert.rejects(() => validatePublicUrl('file:///C:/Windows/win.ini'));
});

test('write_file, read_file, edit_file, list_dir e get_info funzionano in sicurezza nel workspace', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-portal-'));
  try {
    assert.throws(() => resolveWorkspacePath(ws, '../escape.txt'));
    const infoOn = await executePortalTool('get_info', {}, { workspace: ws, allowInternet: true, allowLocalWrite: true });
    assert.equal(infoOn.ok, true);
    assert.match(infoOn.output, /"internet_access": true/);
    assert.match(infoOn.output, /web_search/);

    const infoOff = await executePortalTool('get_info', {}, { workspace: ws, allowInternet: false, allowLocalWrite: false });
    assert.equal(infoOff.ok, true);
    assert.match(infoOff.output, /"internet_access": false/);

    const w = await executePortalTool('write_file', { path: 'nota.md', content: '# Test\nRiga 1' }, { workspace: ws, allowInternet: true, allowLocalWrite: true });
    assert.equal(w.ok, true);
    const e = await executePortalTool('edit_file', { path: 'nota.md', target: 'Riga 1', replacement: 'Riga 2' }, { workspace: ws, allowInternet: true, allowLocalWrite: true });
    assert.equal(e.ok, true);
    const r = await executePortalTool('read_file', { path: 'nota.md' }, { workspace: ws, allowInternet: true, allowLocalWrite: true });
    assert.equal(r.ok, true);
    assert.match(r.output, /Riga 2/);
    const blocked = await executePortalTool('write_file', { path: 'x.txt', content: 'no' }, { workspace: ws, allowInternet: false, allowLocalWrite: false });
    assert.equal(blocked.ok, false);
    // get_info + list_dir + read_file = 3 tools when internet and write are disabled
    assert.equal(getPortalToolSchemas({ allowInternet: false, allowLocalWrite: false }).length, 3);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('web_search e web_fetch live funzionano su domini pubblici (inclusi IPv6)', async () => {
  const res = await runWebSearch('Qwen4 35B A3B', 'web');
  assert.equal(res.ok, true);
  assert.ok(res.results.length > 0, 'Deve restituire almeno 1 risultato web reale');

  const page = await runWebFetch('https://example.com');
  assert.equal(page.ok, true, `web_fetch fallito: ${page.text}`);
  assert.match(page.text, /Example Domain/i);
});

test('endpoint nativi /tools, boot.js e /v1/chat/completions funzionano end-to-end', async () => {
  const seenChatBodies = [];
  let fallbackRound = 0;

  // Mock upstream llama-server
  const mockLlama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Llama Chat</title></head><body><div id="app"></div></body></html>');
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const body = JSON.parse(raw);
      seenChatBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });

      // Simulate fallback tool-loop call when requested by test message
      const lastMsg = body.messages[body.messages.length - 1];
      if (lastMsg.content === 'test-length') {
        const chunk = { choices: [{ delta: { content: 'PRIMA_PARTE' }, finish_reason: 'length' }] };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (body.messages.some((m) => m.content === 'test-fallback-tool') && fallbackRound < 12) {
        fallbackRound++;
        const chunk = {
          id: 'cmpl-1',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: `call_info_${fallbackRound}`, type: 'function', function: { name: 'get_info', arguments: '{}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const replyText =
        lastMsg?.role === 'tool' && lastMsg.name === 'get_info'
          ? `INFO_OK:${lastMsg.content.includes('"internet_access": true')}`
          : 'NATIVE_STREAM_OK';
      const chunk = {
        id: 'cmpl-2',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: replyText }, finish_reason: 'stop' }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => mockLlama.listen(0, '127.0.0.1', resolve));
  const llamaPort = mockLlama.address().port;
  const portal = createPortalServer({ llamaUrl: `http://127.0.0.1:${llamaPort}` });
  await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
  const portalPort = portal.address().port;
  const base = `http://127.0.0.1:${portalPort}`;

  try {
    // 1. HTML injects boot.js in <head> BEFORE enhance.js at </body>
    const html = await fetch(`${base}/`).then((r) => r.text());
    const bootIdx = html.indexOf('/_qwen4_ext/boot.js');
    const enhanceIdx = html.indexOf('/_qwen4_ext/enhance.js');
    assert.ok(bootIdx > 0 && enhanceIdx > bootIdx, 'boot.js deve essere iniettato prima di enhance.js');
    const portalToken = /<meta name="qwen4-portal-token" content="([^"]+)">/.exec(html)?.[1];
    assert.ok(portalToken, 'il token portale deve essere nel meta tag di GET /');

    // 2. GET /tools returns Llama Chat native server tools schema including web_search, web_fetch, get_info
    const toolsList = await fetch(`${base}/tools`).then((r) => r.json());
    assert.ok(Array.isArray(toolsList));
    const names = toolsList.map((t) => t.tool);
    assert.ok(names.includes('get_info'));
    assert.ok(names.includes('web_search'));
    assert.ok(names.includes('web_fetch'));
    assert.ok(toolsList.every((t) => t.definition?.type === 'function' && typeof t.uses_cwd === 'boolean'));

    // 3. POST /tools executes get_info and respects X-Qwen4-Internet: 0
    const infoRes = await fetch(`${base}/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Qwen4-Internet': '1', 'X-Portal-Token': portalToken },
      body: JSON.stringify({ tool: 'get_info', params: {} }),
    }).then((r) => r.json());
    assert.match(infoRes.plain_text_response, /"internet_access": true/);

    const blockedSearch = await fetch(`${base}/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Qwen4-Internet': '0', 'X-Portal-Token': portalToken },
      body: JSON.stringify({ tool: 'web_search', params: { query: 'test' } }),
    }).then((r) => r.json());
    assert.match(blockedSearch.error, /disattivato/i);

    // 4. Native mode chat completion strips web_search when X-Qwen4-Internet: 0 and includes it when 1
    const nativeOn = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen4-Internet': '1',
        'X-Qwen4-Native-Tools': '1',
      },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'hai accesso al web?' }],
        tools: [{ type: 'function', function: { name: 'run_javascript', parameters: {} } }],
      }),
    }).then((r) => r.text());
    assert.match(nativeOn, /NATIVE_STREAM_OK/);
    const reqOn = seenChatBodies[seenChatBodies.length - 1];
    assert.ok(reqOn.tools.some((t) => t.function.name === 'web_search'));
    assert.ok(reqOn.tools.some((t) => t.function.name === 'web_fetch'));
    assert.match(reqOn.messages[0].content, /HAI ACCESSO REALE E LIVE A INTERNET/);

    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen4-Internet': '0',
        'X-Qwen4-Native-Tools': '1',
      },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'offline test' }],
        tools: [{ type: 'function', function: { name: 'web_search', parameters: {} } }],
      }),
    }).then((r) => r.text());
    const reqOff = seenChatBodies[seenChatBodies.length - 1];
    assert.equal(reqOff.tools.some((t) => t.function.name === 'web_search'), false);

    // 5. Fallback mode executes server tool get_info inside proxy loop
    const fbSse = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Qwen4-Internet': '1' },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: 'user', content: 'test-fallback-tool' }],
      }),
    }).then((r) => r.text());
    assert.match(fbSse, /INFO_OK:true/);
    assert.equal(fallbackRound, 12);
    for (const explicitLimit of [false, true]) {
      const result = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'test-length' }], ...(explicitLimit ? { max_tokens: 12 } : {}) }),
      }).then((r) => r.text());
      assert.match(result, /PRIMA_PARTE/);
      if (explicitLimit) assert.match(result, /"finish_reason":"length"/);
      else assert.match(result, /NATIVE_STREAM_OK/);
    }
  } finally {
    portal.close();
    mockLlama.close();
  }
});

// ------------------------------------------------------------------ Hardening: token di sessione, estensione, workspace
const IS_WIN = process.platform === 'win32';

async function startHardenedPortal(t) {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Llama Chat</title></head><body><div id="app"></div></body></html>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const fx = makeFixtures(mkTmp());
  const portal = createPortalServer({
    llamaUrl: `http://127.0.0.1:${upstream.address().port}`,
    communication: { sessionsDir: fx.sessionsDir, adaptersDir: fx.adaptersDir, manifestPath: fx.manifestPath, dashboardDir: fx.dashboardDir },
  });
  await new Promise((r) => portal.listen(0, '127.0.0.1', r));
  const port = portal.address().port;
  const json = { 'Content-Type': 'application/json' };
  const original = (await rawRequest({ port, path: '/api/status' })).json.workspace;
  t.after(async () => {
    // ripristina il workspace attivo (stato globale del modulo)
    await rawRequest({ port, method: 'POST', path: '/api/workspace', headers: { ...json, 'X-Portal-Token': portal.portalToken }, body: { workspace: original } });
    portal.closeAllConnections();
    portal.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  return { portal, port, json, token: portal.portalToken, original };
}

const PRIVILEGED_ENDPOINTS = [
  ['/tools', { tool: 'get_info', params: {} }],
  ['/_qwen4_ext/config', { allowInternet: true }],
  ['/_qwen4_ext/workspace', { workspace: os.tmpdir() }],
  ['/api/workspace', { workspace: os.tmpdir() }],
];

test('token portale: 401 senza token o con token errato sui 4 endpoint mutanti, 200 con X-Portal-Token o Bearer', async (t) => {
  const { port, json, token } = await startHardenedPortal(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-ws-ok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bodies = {
    '/tools': { tool: 'get_info', params: {} },
    '/_qwen4_ext/config': { allowInternet: true, workspace: dir },
    '/_qwen4_ext/workspace': { workspace: dir },
    '/api/workspace': { workspace: dir },
  };
  for (const [p] of PRIVILEGED_ENDPOINTS) {
    const none = await rawRequest({ port, method: 'POST', path: p, headers: json, body: bodies[p] });
    assert.equal(none.status, 401, `${p} senza token`);
    assert.equal(none.json.ok, false);
    const wrong = await rawRequest({ port, method: 'POST', path: p, headers: { ...json, 'X-Portal-Token': 'sbagliato' }, body: bodies[p] });
    assert.equal(wrong.status, 401, `${p} token errato`);
    const wrongBearer = await rawRequest({ port, method: 'POST', path: p, headers: { ...json, Authorization: 'Bearer sbagliato' }, body: bodies[p] });
    assert.equal(wrongBearer.status, 401, `${p} Bearer errato`);
    const viaHeader = await rawRequest({ port, method: 'POST', path: p, headers: { ...json, 'X-Portal-Token': token }, body: bodies[p] });
    assert.equal(viaHeader.status, 200, `${p} con X-Portal-Token: ${viaHeader.text}`);
    const viaBearer = await rawRequest({ port, method: 'POST', path: p, headers: { ...json, Authorization: `Bearer ${token}` }, body: bodies[p] });
    assert.equal(viaBearer.status, 200, `${p} con Bearer: ${viaBearer.text}`);
  }
  // il token del canale /communication NON vale come token portale
  const commTokenAttempt = await rawRequest({ port, method: 'POST', path: '/tools', headers: { ...json, 'X-Portal-Token': 'x'.repeat(43) }, body: bodies['/tools'] });
  assert.equal(commTokenAttempt.status, 401);
});

test('token portale: solo nel meta tag di GET / con Host loopback, mai in boot.js/enhance.js, assente con Host non loopback', async (t) => {
  const { port, token } = await startHardenedPortal(t);
  const home = await rawRequest({ port, path: '/' });
  assert.equal(home.status, 200);
  const meta = /<meta name="qwen4-portal-token" content="([^"]+)">/.exec(home.text);
  assert.equal(meta?.[1], token);
  assert.ok(home.text.indexOf('qwen4-portal-token') < home.text.indexOf('/_qwen4_ext/boot.js'), 'meta prima di boot.js');
  const localhostHost = await rawRequest({ port, path: '/', headers: { Host: `localhost:${port}` } });
  assert.match(localhostHost.text, /qwen4-portal-token/);

  const rebinding = await rawRequest({ port, path: '/', headers: { Host: 'evil.example.com' } });
  assert.equal(rebinding.status, 403);
  assert.equal(rebinding.text.includes(token), false);

  for (const file of ['/_qwen4_ext/boot.js', '/_qwen4_ext/enhance.js']) {
    const js = await rawRequest({ port, path: file });
    assert.equal(js.status, 200);
    assert.equal(js.text.includes(token), false, `${file} non deve contenere il token`);
    assert.match(js.text, /qwen4-portal-token/, `${file} legge il token dal meta tag`);
  }
  assert.equal(JSON.stringify((await rawRequest({ port, path: '/api/status' })).json).includes(token), false);
});

test('origin estensione: 403 su tutto cio che non e /communication/* (anche con token valido)', async (t) => {
  const { port, json, token } = await startHardenedPortal(t);
  const ext = { ...json, Origin: TEST_EXTENSION_ORIGIN, 'X-Portal-Token': token };
  for (const [p, body] of PRIVILEGED_ENDPOINTS) {
    const r = await rawRequest({ port, method: 'POST', path: p, headers: ext, body });
    assert.equal(r.status, 403, `${p} da origin estensione`);
  }
  assert.equal((await rawRequest({ port, path: '/api/status', headers: { Origin: TEST_EXTENSION_ORIGIN } })).status, 403);
  assert.equal((await rawRequest({ port, path: '/', headers: { Origin: TEST_EXTENSION_ORIGIN } })).status, 403);
  assert.equal((await rawRequest({ port, path: '/tools', headers: { Origin: TEST_EXTENSION_ORIGIN } })).status, 403);
  // /communication/* resta raggiungibile dall'estensione (la guardia di portale non la blocca)
  const comm = await rawRequest({ port, path: '/communication/app.js', headers: { Origin: TEST_EXTENSION_ORIGIN } });
  assert.notEqual(comm.status, 403);
});

test('workspace/config: cartelle inesistenti, radice disco, sistema, UNC e NUL rifiutate (400) senza creare nulla', async (t) => {
  const { port, json, token, original } = await startHardenedPortal(t);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-ws-bad-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const missing = path.join(parent, 'non-esiste', 'annidata');
  const aFile = path.join(parent, 'file.txt');
  fs.writeFileSync(aFile, 'x');
  const bad = [missing, aFile, 'relativo\\dir', '', 'C:\\dir\u0000x', '\\\\server\\share\\dir', '//server/share/dir', '\\\\?\\C:\\Windows', '\\\\.\\C:\\'];
  if (IS_WIN) bad.push('C:\\', `${process.env.SystemRoot}`, `${process.env.SystemRoot}\\System32`, process.env.ProgramFiles, process.env.ProgramData);
  const auth = { ...json, 'X-Portal-Token': token };
  for (const ws of bad.filter(Boolean).concat([''])) {
    for (const p of ['/_qwen4_ext/workspace', '/api/workspace', '/_qwen4_ext/config']) {
      if (ws === '' && p === '/_qwen4_ext/config') continue; // workspace vuoto in config = nessuna modifica (richiesta valida)
      const r = await rawRequest({ port, method: 'POST', path: p, headers: auth, body: { workspace: ws, allowInternet: false } });
      assert.equal(r.status, 400, `${p} <- ${JSON.stringify(ws)}: ${r.text}`);
      assert.equal(r.json.ok, false);
      assert.ok(typeof r.json.error === 'string' && r.json.error.length > 0);
    }
  }
  assert.equal(fs.existsSync(path.join(parent, 'non-esiste')), false, 'nessuna cartella deve essere creata');
  const status = (await rawRequest({ port, path: '/api/status' })).json;
  assert.equal(status.workspace, original, 'workspace invariato dopo richieste rifiutate');
  assert.equal(status.allowInternet, true, 'config rifiutata non applica modifiche parziali');
  // non-stringa
  const num = await rawRequest({ port, method: 'POST', path: '/api/workspace', headers: auth, body: { workspace: 42 } });
  assert.equal(num.status, 400);
  // il header X-Qwen4-Workspace non crea mai cartelle: ripiega sul workspace attivo
  await rawRequest({ port, method: 'POST', path: '/tools', headers: { ...auth, 'X-Qwen4-Workspace': encodeURIComponent(missing) }, body: { tool: 'get_info', params: {} } });
  assert.equal(fs.existsSync(path.join(parent, 'non-esiste')), false);
});

test('validateWorkspaceDirectory: accetta una cartella reale e ritorna il realpath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-ws-valid-'));
  try {
    assert.equal(validateWorkspaceDirectory(dir), fs.realpathSync.native(dir));
    assert.throws(() => validateWorkspaceDirectory(undefined), /mancante|non valido/);
    assert.throws(() => validateWorkspaceDirectory(`${dir}\0`), /NUL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveWorkspacePath: blocca escape via junction/symlink, .git in scrittura, NUL, UNC', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-resolve-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'segreto');

  // percorsi legittimi invariati
  assert.equal(resolveWorkspacePath(ws, 'src/a.txt'), path.join(ws, 'src', 'a.txt'));
  assert.equal(resolveWorkspacePath(ws, ''), ws);
  assert.equal(resolveWorkspacePath(ws, undefined), ws);
  assert.throws(() => resolveWorkspacePath(ws, '..\\outside\\secret.txt'));
  assert.throws(() => resolveWorkspacePath(ws, path.join(outside, 'secret.txt')));

  // .git: lettura ancora possibile, scrittura vietata
  assert.doesNotThrow(() => resolveWorkspacePath(ws, '.git/config'));
  assert.throws(() => resolveWorkspacePath(ws, '.git/config', { write: true }), /\.git/);
  assert.throws(() => resolveWorkspacePath(ws, 'src/../.git/hooks/pre-commit', { write: true }), /\.git/);
  assert.doesNotThrow(() => resolveWorkspacePath(ws, 'src/a.txt', { write: true }));

  assert.throws(() => resolveWorkspacePath(ws, 'a\0.txt'), /NUL/);
  assert.throws(() => resolveWorkspacePath(ws, '\\\\server\\share\\x'), /UNC/);
  assert.throws(() => resolveWorkspacePath(ws, '//server/share/x'), /UNC/);

  const link = path.join(ws, 'link');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      t.diagnostic(`junction/symlink non creabile (${err.code}): parte del test saltata`);
      return;
    }
    throw err;
  }
  assert.throws(() => resolveWorkspacePath(ws, 'link/secret.txt'), /fuori dal workspace/);
  assert.throws(() => resolveWorkspacePath(ws, 'link/nuovo.txt', { write: true }), /fuori dal workspace/);
  assert.throws(() => resolveWorkspacePath(ws, 'link'), /fuori dal workspace/);
});

test('executePortalTool: write_file/edit_file non scrivono dentro .git ne attraverso una junction', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-tool-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(ws, '.git', 'config'), 'keep');
  const ctx = { workspace: ws, allowInternet: false, allowLocalWrite: true };
  const w = await executePortalTool('write_file', { path: '.git/config', content: 'pwn' }, ctx);
  assert.equal(w.ok, false);
  assert.equal(fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8'), 'keep');
  const e = await executePortalTool('edit_file', { path: '.git/config', target: 'keep', replacement: 'pwn' }, ctx);
  assert.equal(e.ok, false);
  assert.equal(fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8'), 'keep');
  try {
    fs.symlinkSync(outside, path.join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') return;
    throw err;
  }
  const viaLink = await executePortalTool('write_file', { path: 'link/pwn.txt', content: 'x' }, ctx);
  assert.equal(viaLink.ok, false);
  assert.equal(fs.existsSync(path.join(outside, 'pwn.txt')), false);
});

test('resolveWorkspacePath (Windows): nomi di dispositivo e alternate data stream rifiutati', { skip: !IS_WIN }, () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-win-'));
  try {
    for (const bad of ['CON', 'con', 'nul.txt', 'sub/COM1.log', 'LPT9', 'aux.tar.gz', 'NUL.', 'a.txt:stream', 'a.txt:stream:$DATA', 'dir/b:c']) {
      assert.throws(() => resolveWorkspacePath(ws, bad), undefined, bad);
    }
    for (const ok of ['console.txt', 'nullable.js', 'com10.txt', 'src/lpt.md']) {
      assert.doesNotThrow(() => resolveWorkspacePath(ws, ok), ok);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('decodeEntities: entita numeriche valide, fuori intervallo/surrogati sicuri, &amp; decodificato per ultimo', () => {
  assert.equal(decodeEntities('&#x41;&#66;&#x1F600;'), 'AB\u{1F600}');
  assert.doesNotThrow(() => decodeEntities('&#x110000;'));
  assert.doesNotThrow(() => decodeEntities('&#xD800;'));
  assert.doesNotThrow(() => decodeEntities('&#99999999999;'));
  assert.equal(decodeEntities('a&#x110000;b'), 'a\uFFFDb');
  assert.equal(decodeEntities('a&#xD800;b'), 'a\uFFFDb');
  assert.equal(decodeEntities('a&#xDFFF;b'), 'a\uFFFDb');
  assert.equal(decodeEntities('a&#1114112;b'), 'a\uFFFDb');
  assert.equal(decodeEntities('&amp;lt;'), '&lt;');
  assert.equal(decodeEntities('&amp;amp;'), '&amp;');
  assert.equal(decodeEntities('&amp;#60;'), '&#60;');
  assert.equal(decodeEntities('Tom &amp; Jerry &quot;ok&quot; &#39;x&#39;'), 'Tom & Jerry "ok" \'x\'');
});

test('validatePublicUrl: rifiuta credenziali, .localhost e host con punto finale', async () => {
  await assert.rejects(() => validatePublicUrl('http://user:pw@example.com'), /credenziali/);
  await assert.rejects(() => validatePublicUrl('http://user@example.com'), /credenziali/);
  await assert.rejects(() => validatePublicUrl('http://foo.localhost'), /locali/);
  await assert.rejects(() => validatePublicUrl('http://a.b.localhost:8080/x'), /locali/);
  await assert.rejects(() => validatePublicUrl('http://localhost.'), /locali/);
  await assert.rejects(() => validatePublicUrl('http://localhost.:3000'), /locali/);
  await assert.rejects(() => validatePublicUrl('http://127.0.0.1./'));
  await assert.rejects(() => validatePublicUrl('http://printer.local./'), /locali/);
  await assert.rejects(() => validatePublicUrl('http://[::1]/'));
});
