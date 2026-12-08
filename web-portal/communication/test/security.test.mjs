import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  extensionIdFromPublicKey, generateToken, guardRequest, guardUpgrade, isLocalHost, loadExtensionOrigin, tokenEquals, writeTokenFile,
} from '../security.mjs';
import { createPortalServer } from '../../server.mjs';
import { makeFixtures, mkTmp, rawRequest, TEST_EXTENSION_ID, TEST_EXTENSION_ORIGIN, TEST_PUBLIC_KEY } from './_helpers.mjs';

const PORT = 8088;
const req = (method, headers = {}, localPort = PORT) => ({ method, headers: { host: `127.0.0.1:${localPort}`, ...headers }, socket: { localPort } });

test('extensionIdFromPublicKey: coincide con il calcolo indipendente e con l\'ID atteso', () => {
  // calcolo indipendente: SHA-256 -> primi 32 caratteri hex -> tabella 0-f => a-p
  const hex = crypto.createHash('sha256').update(Buffer.from(TEST_PUBLIC_KEY, 'base64')).digest('hex').slice(0, 32);
  const table = Object.fromEntries([...'0123456789abcdef'].map((c, i) => [c, 'abcdefghijklmnop'[i]]));
  const independent = [...hex].map((c) => table[c]).join('');
  assert.equal(independent, TEST_EXTENSION_ID);
  assert.equal(extensionIdFromPublicKey(TEST_PUBLIC_KEY), TEST_EXTENSION_ID);
  assert.match(extensionIdFromPublicKey(TEST_PUBLIC_KEY), /^[a-p]{32}$/);
});

test('loadExtensionOrigin: legge il manifest, null se assente o senza chiave', () => {
  const dir = mkTmp();
  const good = path.join(dir, 'manifest.json');
  fs.writeFileSync(good, JSON.stringify({ key: TEST_PUBLIC_KEY }));
  assert.equal(loadExtensionOrigin(good), TEST_EXTENSION_ORIGIN);
  assert.equal(loadExtensionOrigin(path.join(dir, 'missing.json')), null);
  const nokey = path.join(dir, 'nokey.json');
  fs.writeFileSync(nokey, '{"name":"x"}');
  assert.equal(loadExtensionOrigin(nokey), null);
  fs.writeFileSync(nokey, 'garbage');
  assert.equal(loadExtensionOrigin(nokey), null);
});

test('isLocalHost: solo loopback con qualsiasi porta', () => {
  for (const ok of ['127.0.0.1', '127.0.0.1:8088', 'localhost', 'LOCALHOST:3000', '[::1]', '[::1]:8088']) assert.equal(isLocalHost(ok), true, ok);
  for (const bad of [undefined, '', 'evil.com', '127.0.0.1.evil.com', 'localhost.evil.com:80', '0.0.0.0:8088', '127.0.0.1:abc', '192.168.1.5:8088', 'evil.com:80@127.0.0.1']) {
    assert.equal(isLocalHost(bad), false, String(bad));
  }
});

test('token: 32 byte base64url, uguaglianza length-safe', () => {
  const a = generateToken();
  const b = generateToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.equal(tokenEquals(a, a), true);
  assert.equal(tokenEquals(a, b), false);
  assert.equal(tokenEquals(a, a.slice(0, 10)), false);
  assert.equal(tokenEquals(a, ''), false);
  assert.equal(tokenEquals(undefined, a), false);
  assert.equal(tokenEquals(a, ['x']), false);
});

test('writeTokenFile: crea la cartella e sovrascrive', () => {
  const dir = path.join(mkTmp(), 'nested', '.runtime');
  const file = writeTokenFile(dir, 'tok-1');
  assert.equal(fs.readFileSync(file, 'utf8'), 'tok-1');
  writeTokenFile(dir, 'tok-2');
  assert.equal(fs.readFileSync(path.join(dir, 'comm-token'), 'utf8'), 'tok-2');
});

test('guardRequest: matrice Host/Origin/Sec-Fetch-Site', () => {
  const g = (r) => guardRequest(r, { extensionOrigin: TEST_EXTENSION_ORIGIN });
  assert.equal(g(req('GET')), null);
  assert.equal(g(req('GET', { host: 'evil.com' }))?.status, 403, 'Host errato su GET');
  assert.equal(g(req('POST', { host: 'evil.com:8088' }))?.status, 403);
  assert.equal(g(req('POST', { origin: 'https://evil.example' }))?.status, 403, 'Origin straniero');
  assert.equal(g(req('POST', { origin: 'null' }))?.status, 403);
  assert.equal(g(req('POST', { origin: 'http://127.0.0.1:9999' }))?.status, 403, 'porta diversa da quella locale');
  assert.equal(g(req('POST', { origin: `http://127.0.0.1:${PORT}` })), null);
  assert.equal(g(req('POST', { origin: `http://localhost:${PORT}` })), null);
  assert.equal(g(req('POST', { origin: `http://[::1]:${PORT}` })), null);
  assert.equal(g(req('POST')), null, 'senza Origin (CLI)');
  assert.equal(g(req('POST', { 'sec-fetch-site': 'cross-site' }))?.status, 403);
  assert.equal(g(req('POST', { 'sec-fetch-site': 'same-site' }))?.status, 403);
  assert.equal(g(req('POST', { 'sec-fetch-site': 'same-origin' })), null);
  assert.equal(g(req('POST', { 'sec-fetch-site': 'none' })), null);
  assert.equal(g(req('POST', { origin: TEST_EXTENSION_ORIGIN })), null);
  assert.equal(g(req('DELETE', { origin: 'https://evil.example' }))?.status, 403);
  assert.equal(guardRequest(req('POST', { origin: TEST_EXTENSION_ORIGIN }), { extensionOrigin: null })?.status, 403, 'senza manifest l\'origin estensione non è ammesso');
  assert.equal(g(req('GET', { origin: 'https://evil.example' })), null, 'GET non modifica stato');
});

test('guardUpgrade: Origin obbligatorio e classificato', () => {
  const ext = { extensionOrigin: TEST_EXTENSION_ORIGIN };
  assert.equal(guardUpgrade(req('GET', { origin: `http://127.0.0.1:${PORT}` }), ext).kind, 'local');
  assert.equal(guardUpgrade(req('GET', { origin: TEST_EXTENSION_ORIGIN }), ext).kind, 'extension');
  assert.equal(guardUpgrade(req('GET'), ext).status, 403);
  assert.equal(guardUpgrade(req('GET', { origin: 'https://evil.example' }), ext).status, 403);
  assert.equal(guardUpgrade(req('GET', { host: 'evil.com', origin: `http://127.0.0.1:${PORT}` }), ext).status, 403);
});

test('portale reale: guardia su tutte le rotte, workspace invariato, API con token', async (t) => {
  const root = mkTmp();
  const fx = makeFixtures(root);
  const server = createPortalServer({
    llamaUrl: 'http://127.0.0.1:9',
    communication: { sessionsDir: fx.sessionsDir, adaptersDir: fx.adaptersDir, manifestPath: fx.manifestPath, dashboardDir: fx.dashboardDir },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const json = { 'Content-Type': 'application/json' };

  const before = await rawRequest({ port, path: '/api/status' });
  const victim = path.join(root, 'victim-dir');

  const cross = await rawRequest({ port, method: 'POST', path: '/_qwen4_ext/config', headers: { ...json, Origin: 'https://evil.example' }, body: { workspace: victim } });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.ok, false);
  assert.equal(fs.existsSync(victim), false, 'la cartella non deve essere creata');
  const crossSite = await rawRequest({ port, method: 'POST', path: '/tools', headers: { ...json, 'Sec-Fetch-Site': 'cross-site' }, body: { tool: 'get_info' } });
  assert.equal(crossSite.status, 403);
  const badHost = await rawRequest({ port, path: '/api/status', headers: { Host: 'evil.com' } });
  assert.equal(badHost.status, 403);

  const after = await rawRequest({ port, path: '/api/status' });
  assert.equal(JSON.parse(after.text).workspace, JSON.parse(before.text).workspace, 'workspace invariato');

  // /tools richiede il token portale (qui letto da server.portalToken: l'upstream finto non serve la pagina GET /)
  const portal = { 'X-Portal-Token': server.portalToken };
  const sameOrigin = await rawRequest({ port, method: 'POST', path: '/tools', headers: { ...json, ...portal, Origin: `http://127.0.0.1:${port}` }, body: '{' });
  assert.equal(sameOrigin.status, 400, 'Origin locale ammesso (JSON invalido -> 400 dal gestore)');
  const noOrigin = await rawRequest({ port, method: 'POST', path: '/tools', headers: { ...json, ...portal }, body: '{' });
  assert.equal(noOrigin.status, 400);

  // API /api/communication: token obbligatorio
  assert.equal((await rawRequest({ port, path: '/api/communication/state' })).status, 401);
  assert.equal((await rawRequest({ port, path: '/api/communication/state', headers: { 'X-Qwen4-Token': 'sbagliato' } })).status, 401);
  assert.equal((await rawRequest({ port, path: '/api/communication/nope', headers: { 'X-Qwen4-Token': 'sbagliato' } })).status, 401);
  const ok = await rawRequest({ port, path: '/api/communication/state', headers: { 'X-Qwen4-Token': server.communication.token } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.active, null);
  assert.equal(ok.json.extension.connected, false);
  const unknown = await rawRequest({ port, path: '/api/communication/nope', headers: { 'X-Qwen4-Token': server.communication.token } });
  assert.equal(unknown.status, 404);
  // POST dell'API con Origin straniero: bloccato dalla guardia anche con token valido
  const csrf = await rawRequest({ port, method: 'POST', path: '/api/communication/sessions', headers: { ...json, Origin: 'https://evil.example', 'X-Qwen4-Token': server.communication.token }, body: { goal: 'x' } });
  assert.equal(csrf.status, 403);
});
