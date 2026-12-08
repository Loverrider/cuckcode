/*
 * QWEN4 Communication Bridge - background.js (MV3 service worker, classic script)
 *
 * WebSocket client of the local portal (PROTOCOL sections 2 and 5) + router to the bound tab's
 * content script. Security: the session token lives only in chrome.storage.session (never in local
 * storage, never logged); pairing is accepted only from the dashboard origin; content-script events
 * only from the bound tab; only allowlisted message types are routed; every payload is re-validated.
 */
importScripts('lib/adapter-core.js');

const Core = globalThis.Qwen4AdapterCore;
const WS_URL = 'ws://127.0.0.1:8088/communication/ws';
const PAIR_PREFIXES = ['http://127.0.0.1:8088/communication', 'http://localhost:8088/communication'];
const BRIDGE_FILES = ['lib/adapter-core.js', 'content/bridge.js'];
const VERSION = chrome.runtime.getManifest().version;
const ALARM = 'qwen4-keepalive';

// server -> extension (PROTOCOL 5)
const SERVER_TYPES = new Set(['tab.bind', 'prompt.send', 'prompt.retry', 'answer.forceRead', 'probe', 'picker.start', 'abort']);
// content script -> server (PROTOCOL 5)
const CONTENT_EVENTS = new Set(['ext.state', 'prompt.accepted', 'answer.progress', 'answer.final', 'answer.error',
  'probe.result', 'picker.result']);
const PAGE_STATES = new Set(['READY', 'GENERATING', 'WAITING_FOR_HUMAN', 'NO_TAB', 'ERROR']);
const MAX_PENDING = 8;

const st = {
  ws: null,
  authed: false,
  backoff: 1000,
  reconnectTimer: null,
  pingTimer: null,
  token: null,
  boundTabId: null,
  adapter: null,
  target: null,
  tabState: { tabId: null, url: null, pageState: 'NO_TAB', reason: null, adapterId: null },
  bridgeReady: false,
  ensuring: false,
  pending: [],
  lastProbe: null,
  lastPicker: null
};

const hydrated = hydrate();

/* ------------------------------------------------------------ state */

async function hydrate() {
  try {
    const s = await chrome.storage.session.get(['token', 'boundTabId', 'adapter', 'target', 'tabState']);
    st.token = typeof s.token === 'string' ? s.token : null;
    st.adapter = s.adapter || null;
    st.target = s.target || null;
    if (s.tabState) st.tabState = s.tabState;
    if (Number.isInteger(s.boundTabId)) {
      const tab = await getTab(s.boundTabId);
      st.boundTabId = tab ? tab.id : null;
    }
  } catch (e) { /* storage.session unavailable: start empty */ }
}

function persist() {
  const data = { boundTabId: st.boundTabId, adapter: st.adapter, target: st.target, tabState: st.tabState };
  return chrome.storage.session.set(data).catch(function () { /* ignore */ });
}

async function getTab(id) {
  try { return await chrome.tabs.get(id); } catch (e) { return null; }
}

/* -------------------------------------------------------- websocket */

function sendEnvelope(type, payload, allowUnauthed) {
  const ws = st.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || (!st.authed && !allowUnauthed)) return false;
  try {
    ws.send(JSON.stringify({ v: 1, type, id: crypto.randomUUID(), ts: Date.now(), payload: payload || {} }));
    return true;
  } catch (e) { return false; }
}

function stopPing() { if (st.pingTimer) { clearInterval(st.pingTimer); st.pingTimer = null; } }

function startPing() {
  stopPing();
  st.pingTimer = setInterval(function () { sendEnvelope('ping', {}); }, 20000);
}

function scheduleReconnect() {
  clearTimeout(st.reconnectTimer);
  if (!st.token) return;
  st.reconnectTimer = setTimeout(connect, st.backoff);
  st.backoff = Math.min(st.backoff * 2, 30000);
}

function connect() {
  if (!st.token) return;
  const cur = st.ws;
  if (cur && (cur.readyState === WebSocket.OPEN || cur.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(st.reconnectTimer);
  let ws;
  try { ws = new WebSocket(WS_URL); } catch (e) { scheduleReconnect(); return; }
  st.ws = ws;
  st.authed = false;
  ws.onopen = function () {
    sendEnvelope('hello', { role: 'extension', token: st.token, version: VERSION }, true);
  };
  ws.onmessage = function (ev) { if (st.ws === ws) onServerMessage(ev.data); };
  ws.onerror = function () { /* onclose follows */ };
  ws.onclose = function (ev) {
    if (st.ws !== ws) return;
    st.ws = null;
    st.authed = false;
    stopPing();
    if (ev.code === 4401) { // wrong/old token: forget it, wait for a new pairing from the dashboard
      st.token = null;
      chrome.storage.session.remove('token').catch(function () { /* ignore */ });
      return;
    }
    if (ev.code === 4000) st.backoff = 30000; // replaced by a newer extension connection: do not fight it
    scheduleReconnect();
  };
}

function disconnect() {
  clearTimeout(st.reconnectTimer);
  stopPing();
  const ws = st.ws;
  st.ws = null;
  st.authed = false;
  if (ws) { try { ws.close(1000); } catch (e) { /* ignore */ } }
}

function onServerMessage(data) {
  if (typeof data !== 'string' || data.length > 1048576) return;
  let msg;
  try { msg = JSON.parse(data); } catch (e) { return; }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  if (msg.type === 'welcome') {
    st.authed = true;
    st.backoff = 1000;
    startPing();
    hydrated.then(emitExtState);
    return;
  }
  if (!SERVER_TYPES.has(msg.type)) return; // allowlist (pong, event, unknown ...)
  if (!st.authed) return;
  const payload = msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : {};
  hydrated.then(function () { return route(msg.type, payload); }).catch(function () { /* never throw out of the socket handler */ });
}

/* ----------------------------------------------------- ext.state out */

function emitExtState() {
  const s = st.boundTabId == null
    ? { tabId: null, url: null, pageState: 'NO_TAB', reason: null, adapterId: st.adapter ? st.adapter.id : null }
    : st.tabState;
  sendEnvelope('ext.state', s);
}

function setExtState(pageState, reason, extra) {
  st.tabState = Object.assign({
    tabId: st.boundTabId,
    url: st.tabState.url || null,
    pageState,
    reason: reason || null,
    adapterId: st.adapter ? st.adapter.id : null
  }, extra || {});
  persist();
  sendEnvelope('ext.state', st.tabState);
}

function tabError(turnId, code, detail) {
  if (!isTurnId(turnId)) return;
  sendEnvelope('answer.error', { turnId, code, detail, retryable: true });
}

/* ----------------------------------------------------- validation */

function isTurnId(v) { return typeof v === 'string' && /^[\w.:-]{1,64}$/.test(v); }

function numIn(v, min, max) { return typeof v === 'number' && isFinite(v) && v >= min && v <= max ? v : undefined; }

function validAdapter(a) {
  return a && typeof a === 'object' && !Array.isArray(a) && Core.validateAdapter(a).length === 0 ? a : null;
}

function originPattern(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password ? [u.origin + '/*'] : null;
  } catch (e) { return null; }
}

function urlFits(tabUrl, want) {
  try {
    const a = new URL(tabUrl);
    const b = new URL(want);
    if (a.origin !== b.origin) return 0;
    for (const [k, v] of b.searchParams) if (a.searchParams.get(k) !== v) return 0;
    return 1 + (a.pathname === b.pathname ? 1 : 0);
  } catch (e) { return 0; }
}

/* ------------------------------------------------------ tab binding */

async function permitted(patterns) {
  try { return await chrome.permissions.contains({ origins: patterns }); } catch (e) { return false; }
}

async function bindToTab(adapter, target, tabId) {
  st.adapter = adapter;
  st.target = target;
  st.boundTabId = tabId;
  st.bridgeReady = false;
  st.tabState = { tabId, url: null, pageState: 'READY', reason: null, adapterId: adapter.id };
  await persist();
  ensureBridge();
}

async function handleTabBind(p) {
  const adapter = validAdapter(p.adapter);
  const target = p.target && typeof p.target === 'object' ? p.target : {};
  if (!adapter) { setExtState('ERROR', 'adapter-invalid'); return; }
  const want = typeof target.url === 'string' && target.url ? target.url : adapter.url;
  const ad = JSON.parse(JSON.stringify(adapter));
  if (!ad.matches || !ad.matches.length) ad.matches = originPattern(want) || [];
  if (!ad.matches.length) { setExtState('ERROR', 'permission'); return; }
  if (!(await permitted(ad.matches))) { setExtState('ERROR', 'permission'); return; }

  const tabs = await chrome.tabs.query({ url: ad.matches });
  let best = null;
  let bestScore = 0;
  for (const t of tabs) {
    if (!t.url) continue;
    let sc = urlFits(t.url, want);
    if (sc && t.id === st.boundTabId) sc += 1;
    if (sc > bestScore) { best = t; bestScore = sc; }
  }
  if (best) { await bindToTab(ad, target, best.id); return; }
  let created;
  try { created = await chrome.tabs.create({ url: want, active: false }); } catch (e) { setExtState('ERROR', 'tab-open-failed'); return; }
  await bindToTab(ad, target, created.id); // bridge is bound once the page finishes loading
}

async function pingTab(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { kind: 'cmd', cmd: 'ping', payload: {} });
    return !!(r && r.ok);
  } catch (e) { return false; }
}

/** Make sure the bound tab runs the bridge and is bound; then flush queued commands. */
async function ensureBridge() {
  if (st.ensuring || st.boundTabId == null || !st.adapter) return;
  st.ensuring = true;
  try {
    const tab = await getTab(st.boundTabId);
    if (!tab) { await onTabGone(); return; }
    if (tab.status !== 'complete') return; // tabs.onUpdated(complete) / bridge.ready will call us again
    let ok = await pingTab(tab.id);
    if (!ok) {
      try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: BRIDGE_FILES }); } catch (e) {
        setExtState('ERROR', 'permission');
        failPending('content script cannot be injected');
        return;
      }
      ok = await pingTab(tab.id);
    }
    if (!ok) { setExtState('ERROR', 'no-content-script'); failPending('content script not reachable'); return; }
    await bindBridge();
  } finally { st.ensuring = false; }
}

async function bindBridge() {
  try {
    await chrome.tabs.sendMessage(st.boundTabId, { kind: 'cmd', cmd: 'bind', payload: { adapter: st.adapter } });
    st.bridgeReady = true;
    flushPending();
  } catch (e) { st.bridgeReady = false; }
}

async function onTabGone() {
  st.boundTabId = null;
  st.bridgeReady = false;
  st.pending = [];
  st.tabState = { tabId: null, url: null, pageState: 'NO_TAB', reason: 'tab-closed', adapterId: st.adapter ? st.adapter.id : null };
  await persist();
  sendEnvelope('ext.state', st.tabState);
}

/* -------------------------------------------------- command routing */

function flushPending() {
  const list = st.pending;
  st.pending = [];
  const now = Date.now();
  for (const item of list) {
    if (now - item.at > 120000) { failCmd(item.cmd, item.payload, 'queued command expired'); continue; }
    deliverCmd(item.cmd, item.payload);
  }
}

function failPending(detail) {
  const list = st.pending;
  st.pending = [];
  for (const item of list) failCmd(item.cmd, item.payload, detail);
}

function failCmd(cmd, payload, detail) {
  if (cmd === 'send' || cmd === 'retry' || cmd === 'forceRead') tabError(payload.turnId, 'NO_TAB', detail);
  else sendEnvelope('ext.state', { tabId: null, url: null, pageState: 'NO_TAB', reason: 'tab-closed', adapterId: st.adapter ? st.adapter.id : null });
}

async function deliverCmd(cmd, payload) {
  try {
    await chrome.tabs.sendMessage(st.boundTabId, { kind: 'cmd', cmd, payload });
  } catch (e) {
    st.bridgeReady = false;
    failCmd(cmd, payload, 'content script not reachable');
    ensureBridge();
  }
}

function forwardCmd(cmd, payload) {
  if (st.boundTabId == null) { failCmd(cmd, payload, 'no bound tab (send tab.bind first)'); return; }
  if (!st.bridgeReady) {
    if (st.pending.length >= MAX_PENDING) st.pending.shift();
    st.pending.push({ cmd, payload, at: Date.now() });
    ensureBridge();
    return;
  }
  deliverCmd(cmd, payload);
}

async function route(type, p) {
  switch (type) {
    case 'tab.bind':
      return handleTabBind(p);
    case 'prompt.send': {
      if (!isTurnId(p.turnId)) return;
      if (typeof p.text !== 'string' || !p.text || p.text.length > Core.MAX_TEXT) { tabError(p.turnId, 'SEND_FAILED', 'invalid prompt text'); return; }
      const payload = {
        turnId: p.turnId,
        text: p.text,
        deepThink: p.deepThink === true,
        timeoutMs: numIn(p.timeoutMs, 1000, 7200000),
        quietMs: numIn(p.quietMs, 100, 120000)
      };
      const ad = validAdapter(p.adapter);
      if (ad) payload.adapter = ad;
      return forwardCmd('send', payload);
    }
    case 'prompt.retry':
      if (isTurnId(p.turnId)) forwardCmd('retry', { turnId: p.turnId });
      return;
    case 'answer.forceRead':
      if (isTurnId(p.turnId)) forwardCmd('forceRead', { turnId: p.turnId });
      return;
    case 'probe': {
      const ad = validAdapter(p.adapter);
      return forwardCmd('probe', ad ? { adapter: ad } : {});
    }
    case 'picker.start':
      return forwardCmd('pickerStart', {});
    case 'abort': {
      st.pending = st.pending.filter(function (i) { return i.cmd !== 'send'; });
      if (st.boundTabId != null && st.bridgeReady) deliverCmd('abort', { turnId: isTurnId(p.turnId) ? p.turnId : '' });
      return;
    }
    default:
  }
}

/* ------------------------------------------- content script events */

function cleanState(p) {
  const pageState = PAGE_STATES.has(p.pageState) ? p.pageState : 'ERROR';
  const reason = typeof p.reason === 'string' && p.reason ? p.reason.slice(0, 60) : null;
  return { pageState, reason, adapterId: typeof p.adapterId === 'string' ? p.adapterId.slice(0, 40) : null };
}

async function onContentEvent(msg, sender) {
  await hydrated;
  if (!sender.tab || sender.id !== chrome.runtime.id || sender.tab.id !== st.boundTabId) return;
  if (msg.type === 'bridge.ready') { st.bridgeReady = false; await bindBridge(); return; }
  if (typeof msg.type !== 'string' || !CONTENT_EVENTS.has(msg.type)) return;
  const raw = msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : {};
  let payload = raw;
  if (msg.type === 'ext.state') {
    st.tabState = Object.assign({ tabId: sender.tab.id, url: sender.tab.url || null }, cleanState(raw));
    payload = st.tabState;
    persist();
  } else {
    if ('turnId' in raw && !isTurnId(raw.turnId)) return;
    if (msg.type === 'answer.final') payload = Object.assign({}, raw, { text: Core.truncate(raw.text, Core.MAX_TEXT) });
    if (msg.type === 'probe.result') st.lastProbe = { ts: Date.now(), payload: raw };
    if (msg.type === 'picker.result') st.lastPicker = { ts: Date.now(), payload: raw };
  }
  sendEnvelope(msg.type, payload);
}

/* ---------------------------------------------------------- pairing */

function fromDashboard(url) {
  if (typeof url !== 'string') return false;
  return PAIR_PREFIXES.some(function (p) {
    return url === p || (url.indexOf(p) === 0 && '/?#'.indexOf(url.charAt(p.length)) !== -1);
  });
}

async function onPair(msg, sender) {
  await hydrated;
  const url = sender.url || (sender.tab && sender.tab.url) || '';
  if (!sender.tab || sender.id !== chrome.runtime.id || !fromDashboard(url)) return { ok: false };
  const token = msg.token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) return { ok: false };
  if (token !== st.token) {
    st.token = token;
    await chrome.storage.session.set({ token });
    disconnect();
  }
  st.backoff = 1000;
  connect();
  return { ok: true };
}

/* ------------------------------------------------------------ popup */

async function loadAdapter(id) {
  if (id !== 'universal' && Core.PRESET_IDS.indexOf(id) === -1) return null;
  const r = await fetch(chrome.runtime.getURL('adapters/' + id + '.json'));
  return validAdapter(await r.json());
}

async function popupBind(msg) {
  if (!Number.isInteger(msg.tabId)) return { ok: false, error: 'tab' };
  const tab = await getTab(msg.tabId);
  if (!tab || !tab.url) return { ok: false, error: 'tab' };
  const adapter = await loadAdapter(String(msg.adapterId || ''));
  if (!adapter) return { ok: false, error: 'adapter' };
  const ad = JSON.parse(JSON.stringify(adapter));
  if (!ad.matches || !ad.matches.length) ad.matches = originPattern(tab.url) || [];
  if (!ad.matches.length || !Core.matchesUrl(ad.matches, tab.url)) return { ok: false, error: 'url' };
  if (!(await permitted(ad.matches))) { setExtState('ERROR', 'permission'); return { ok: false, error: 'permission' }; }
  const target = { id: ad.id, label: ad.label, url: tab.url };
  await bindToTab(ad, target, tab.id);
  return { ok: true };
}

async function popupStatus() {
  const tab = st.boundTabId == null ? null : await getTab(st.boundTabId);
  return {
    ok: true,
    version: VERSION,
    paired: !!st.token,
    connected: !!(st.ws && st.ws.readyState === WebSocket.OPEN && st.authed),
    boundTabId: st.boundTabId,
    tabUrl: tab ? tab.url || null : null,
    adapterId: st.adapter ? st.adapter.id : null,
    pageState: st.boundTabId == null ? 'NO_TAB' : st.tabState.pageState,
    reason: st.tabState.reason,
    lastProbe: st.lastProbe,
    lastPicker: st.lastPicker
  };
}

async function onPopup(msg, sender) {
  await hydrated;
  if (sender.tab || sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return { ok: false };
  switch (msg.action) {
    case 'status': return popupStatus();
    case 'bind': return popupBind(msg);
    case 'probe': forwardCmd('probe', st.adapter ? { adapter: st.adapter } : {}); return { ok: true };
    case 'picker': forwardCmd('pickerStart', {}); return { ok: true };
    default: return { ok: false };
  }
}

/* --------------------------------------------------------- listeners */

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.kind === 'event') { onContentEvent(msg, sender).catch(function () { /* ignore */ }); return false; }
  const handler = msg.kind === 'pair' ? onPair : (msg.kind === 'popup' ? onPopup : null);
  if (!handler) return false;
  handler(msg, sender).then(sendResponse, function () { sendResponse({ ok: false }); });
  return true; // async response
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  hydrated.then(function () { if (tabId === st.boundTabId) return onTabGone(); });
});

chrome.tabs.onUpdated.addListener(function (tabId, info, tab) {
  hydrated.then(function () {
    if (tabId !== st.boundTabId || !st.adapter) return;
    const url = info.url || '';
    if (url) {
      const patterns = st.adapter.matches || [];
      if (!Core.matchesUrl(patterns, url)) {
        // left the adapter's origin (typically a login redirect): content script is gone, report it from here
        st.bridgeReady = false;
        const login = /accounts\.|login|signin|sign_in|sign-in|\/auth/i.test(url);
        setExtState(login ? 'WAITING_FOR_HUMAN' : 'ERROR', login ? 'login' : 'navigated-away', { url });
        return;
      }
    }
    if (info.status === 'loading') st.bridgeReady = false; // real navigation/reload only (not SPA pushState)
    if (info.status === 'complete' && Core.matchesUrl(st.adapter.matches || [], tab.url || '')) ensureBridge();
  });
});

chrome.alarms.get(ALARM).then(function (a) {
  if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
});
chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name !== ALARM) return;
  hydrated.then(function () {
    const ws = st.ws;
    if (ws && ws.readyState === WebSocket.OPEN) sendEnvelope('ping', {});
    else connect();
  });
});

chrome.runtime.onStartup.addListener(function () { hydrated.then(connect); });
chrome.runtime.onInstalled.addListener(function () { hydrated.then(connect); });

hydrated.then(connect);
