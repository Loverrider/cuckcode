import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalServer } from '../../server.mjs';
import { encodeClientFrame, makeFixtures, mkTmp, TEST_EXTENSION_ORIGIN, wsConnect } from './_helpers.mjs';

async function startServer(t, communication = {}) {
  const fx = makeFixtures(mkTmp());
  const server = createPortalServer({
    llamaUrl: 'http://127.0.0.1:9',
    communication: { sessionsDir: fx.sessionsDir, adaptersDir: fx.adaptersDir, manifestPath: fx.manifestPath, dashboardDir: fx.dashboardDir, ...communication },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.communication.close(); server.closeAllConnections(); server.close(); });
  return { server, port: server.address().port, token: server.communication.token };
}

test('ws: handshake valido, hello dashboard e welcome', async (t) => {
  const { port, token } = await startServer(t);
  const c = await wsConnect({ port });
  assert.equal(c.status, 101);
  assert.equal(c.headers['sec-websocket-accept'], c.expectedAccept);
  c.sendHello('dashboard', token);
  const welcome = await c.waitMsg((m) => m.type === 'welcome');
  assert.equal(welcome.v, 1);
  assert.equal(welcome.payload.role, 'dashboard');
  assert.equal(welcome.payload.serverVersion, 1);
  assert.equal(welcome.payload.session, null);
  assert.equal(welcome.payload.extension.connected, false);
  c.sendMsg('ping', {});
  await c.waitMsg((m) => m.type === 'pong');
  c.destroy();
});

test('ws: Origin sbagliato, assente o Host sbagliato -> 403 HTTP', async (t) => {
  const { port } = await startServer(t);
  assert.equal((await wsConnect({ port, origin: 'https://evil.example' })).status, 403);
  assert.equal((await wsConnect({ port, omitOrigin: true })).status, 403);
  assert.equal((await wsConnect({ port, host: 'evil.com' })).status, 403);
  assert.equal((await wsConnect({ port, origin: 'http://127.0.0.1:1' })).status, 403, 'porta Origin diversa');
  assert.equal((await wsConnect({ port, pathName: '/altro' })).status, 404);
});

test('ws: token errato -> close 4401', async (t) => {
  const { port } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendHello('dashboard', 'token-sbagliato');
  assert.equal(await c.waitClose(), 4401);
  const d = await wsConnect({ port });
  d.sendMsg('ping', {});
  assert.equal(await d.waitClose(), 4401, 'messaggio diverso da hello prima dell\'autenticazione');
});

test('ws: ruolo/origin incoerenti -> close 4403', async (t) => {
  const { port, token } = await startServer(t);
  const a = await wsConnect({ port });
  a.sendHello('extension', token);
  assert.equal(await a.waitClose(), 4403, 'extension da origin http');
  const b = await wsConnect({ port, origin: TEST_EXTENSION_ORIGIN });
  b.sendHello('dashboard', token);
  assert.equal(await b.waitClose(), 4403, 'dashboard da origin estensione');
  const c = await wsConnect({ port });
  c.sendHello('admin', token);
  assert.equal(await c.waitClose(), 4403, 'ruolo sconosciuto');
});

test('ws: frame non mascherato -> 1002', async (t) => {
  const { port } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendFrame(1, Buffer.from('{"v":1}'), { mask: false });
  assert.equal(await c.waitClose(), 1002);
});

test('ws: payload oltre 1 MiB -> 1009', async (t) => {
  const { port } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendFrame(1, Buffer.alloc(0), { lengthOverride: 2 * 1024 * 1024 });
  assert.equal(await c.waitClose(), 1009);
});

test('ws: binario -> 1003, UTF-8 non valido e JSON non valido -> 1007', async (t) => {
  const { port } = await startServer(t);
  const a = await wsConnect({ port });
  a.sendFrame(2, Buffer.from([1, 2, 3]));
  assert.equal(await a.waitClose(), 1003);
  const b = await wsConnect({ port });
  b.sendFrame(1, Buffer.from([0xff, 0xfe, 0xfd]));
  assert.equal(await b.waitClose(), 1007);
  const c = await wsConnect({ port });
  c.sendFrame(1, Buffer.from('non json'));
  assert.equal(await c.waitClose(), 1007);
});

test('ws: ping di protocollo -> pong con lo stesso payload', async (t) => {
  const { port } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendFrame(9, Buffer.from('abc'));
  const pong = await (await import('./_helpers.mjs')).waitFor(() => c.frames.find((f) => f.opcode === 10), { label: 'pong' });
  assert.equal(pong.payload.toString(), 'abc');
  c.destroy();
});

test('ws: messaggio frammentato (continuation) ricomposto', async (t) => {
  const { port, token } = await startServer(t);
  const c = await wsConnect({ port });
  const hello = Buffer.from(JSON.stringify({ v: 1, type: 'hello', id: 'x', ts: 0, payload: { role: 'dashboard', token } }));
  c.socket.write(encodeClientFrame(1, hello.subarray(0, 20), { fin: false }));
  c.socket.write(encodeClientFrame(0, hello.subarray(20, 40), { fin: false }));
  c.socket.write(encodeClientFrame(0, hello.subarray(40), { fin: true }));
  await c.waitMsg((m) => m.type === 'welcome');
  c.destroy();
});

test('ws: handshake di chiusura (close del client)', async (t) => {
  const { port, token } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendHello('dashboard', token);
  await c.waitMsg((m) => m.type === 'welcome');
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(1000, 0);
  c.sendFrame(8, payload);
  assert.equal(await c.waitClose(), 1000);
});

test('ws: senza hello entro il timeout il server chiude', async (t) => {
  const { port } = await startServer(t, { helloTimeoutMs: 120 });
  const c = await wsConnect({ port });
  assert.equal(await c.waitClose(3000), 4408);
});

test('ws: oltre 50 messaggi al secondo -> 1008', async (t) => {
  const { port, token } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendHello('dashboard', token);
  await c.waitMsg((m) => m.type === 'welcome');
  const burst = Buffer.concat(Array.from({ length: 80 }, () => encodeClientFrame(1, Buffer.from('{"v":1,"type":"ping","payload":{}}'))));
  c.socket.write(burst);
  assert.equal(await c.waitClose(), 1008);
});

test('ws: una sola connessione estensione, la nuova sostituisce la vecchia (4000)', async (t) => {
  const { port, token } = await startServer(t);
  const first = await wsConnect({ port, origin: TEST_EXTENSION_ORIGIN });
  first.sendHello('extension', token);
  await first.waitMsg((m) => m.type === 'welcome');
  const second = await wsConnect({ port, origin: TEST_EXTENSION_ORIGIN });
  second.sendHello('extension', token);
  await second.waitMsg((m) => m.type === 'welcome');
  assert.equal(await first.waitClose(), 4000);
  assert.equal(second.closed, false);
  second.destroy();
});

test('ws: tipi sconosciuti ignorati con alert, cruscotto non può inviare comandi estensione', async (t) => {
  const { port, token } = await startServer(t);
  const c = await wsConnect({ port });
  c.sendHello('dashboard', token);
  await c.waitMsg((m) => m.type === 'welcome');
  c.sendMsg('answer.final', { turnId: 't1', text: 'finto' });
  const alert = await c.waitMsg((m) => m.type === 'event' && m.payload.kind === 'alert');
  assert.equal(alert.payload.data.code, 'UNKNOWN_TYPE');
  c.destroy();
});
