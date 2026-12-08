'use strict';
// Cruscotto /communication. Dati dinamici SOLO via textContent/createElement (mai innerHTML).
(() => {
  const API = '/api/communication';
  const metaEl = document.querySelector('meta[name="qwen4-comm-token"]');
  const TOKEN = metaEl ? metaEl.getAttribute('content') || '' : '';
  const TOKEN_OK = TOKEN !== '' && !TOKEN.startsWith('__QWEN4');

  const STATE_LABELS = {
    DRAFTING: 'Bozza in corso',
    AWAITING_CONFIRM: 'In attesa di conferma',
    SENDING: 'Invio',
    WAITING_WEB: 'Attesa risposta IA web',
    JUDGING: 'Verdetto in corso',
    PAUSED: 'In pausa',
    WAITING_FOR_HUMAN: 'In attesa dell\'utente',
    ERROR_RETRY: 'Errore, serve un nuovo tentativo',
    SYNTHESIZING: 'Sintesi in corso',
    CLOSED: 'Chiusa',
  };
  const PAGE_LABELS = {
    READY: 'Pronta',
    GENERATING: 'Sta rispondendo',
    WAITING_FOR_HUMAN: 'In attesa di login/verifica: completala in Brave',
    NO_TAB: 'Nessuna scheda del sito IA',
    ERROR: 'Errore nella pagina',
  };
  const REASON_LABELS = {
    login: 'login richiesto',
    cloudflare: 'verifica Cloudflare',
    captcha: 'CAPTCHA',
    'tab-closed': 'scheda chiusa',
    permission: 'permesso mancante',
    'extension-missing': 'estensione non connessa',
    'judge-needs-human': 'il Giudice chiede una decisione tua',
  };
  const ROLE_LABELS = {
    local: 'QWEN4 CODE (Locale)',
    judge: 'Verdetto Qwen4 (Giudice)',
    user: 'Utente',
    system: 'Sistema',
  };
  const ENTRY_STATUS = { pending: 'in attesa', sent: 'inviato', rejected: 'scartato' };
  const BAD_VERDICTS = new Set(['DRIFTING', 'FLAWED_THEORY', 'NEEDS_HUMAN']);

  const $ = (id) => document.getElementById(id);

  const S = {
    session: null,
    ext: null,
    latest: null,
    presets: [],
    entries: [], // timeline ordinata per seq
    seen: new Set(),
    alerts: [],
    alertSeen: new Set(),
    lastSeq: 0,
    wsOpen: false,
    httpOk: null, // null = sconosciuto
    ws: null,
    wsDelay: 1000,
    wsTimer: null,
    pendingTurn: null,
    lastError: false,
    busy: false,
    renderedCount: 0,
    dirtyTimeline: false,
  };

  // ---------- util DOM ----------
  function el(tag, opts, children) {
    const n = document.createElement(tag);
    if (opts) {
      if (opts.cls) n.className = opts.cls;
      if (opts.text !== undefined) n.textContent = opts.text;
    }
    for (const ch of children || []) n.appendChild(ch);
    return n;
  }
  function setPill(id, value, level) {
    const p = $(id);
    p.querySelector('.v').textContent = value;
    p.className = 'pill' + (level ? ' ' + level : '');
  }
  function showMsg(id, text, kind) {
    const m = $(id);
    if (!text) {
      m.hidden = true;
      m.textContent = '';
      return;
    }
    m.hidden = false;
    m.textContent = text;
    m.className = 'msg' + (kind === 'info' ? ' info-msg' : '');
  }
  function fmtTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString('it-IT');
    } catch {
      return '';
    }
  }
  function atBottom() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
  }
  function safeHttps(u) {
    try {
      const x = new URL(u);
      return x.protocol === 'https:' ? x.href : null;
    } catch {
      return null;
    }
  }

  // ---------- rete ----------
  async function api(method, path, body) {
    const init = { method, headers: { 'X-Qwen4-Token': TOKEN } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API + path, init);
    } catch (err) {
      S.httpOk = false;
      renderPills();
      throw new Error('Server non raggiungibile');
    }
    S.httpOk = true;
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non JSON */
    }
    if (!res.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || 'Errore HTTP ' + res.status);
    }
    return data;
  }

  // ---------- stato ----------
  function resetSession(id) {
    S.entries = [];
    S.seen = new Set();
    S.alerts = [];
    S.alertSeen = new Set();
    S.lastSeq = 0;
    S.pendingTurn = null;
    S.lastError = false;
    for (const n of Array.from($('timeline').querySelectorAll('.entry'))) n.remove();
    $('alerts').textContent = '';
    S.renderedCount = 0;
  }

  function addEntry(e) {
    if (!e || typeof e !== 'object') return;
    const key = e.seq !== undefined ? e.seq : S.entries.length + ':' + e.ts;
    if (S.seen.has(key)) {
      // aggiorna in place (es. status del messaggio locale)
      const i = S.entries.findIndex((x) => (x.seq !== undefined ? x.seq : null) === e.seq);
      if (i >= 0) {
        S.entries[i] = e;
        S.dirtyTimeline = true;
      }
      return;
    }
    S.seen.add(key);
    S.entries.push(e);
    S.entries.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    if (S.entries[S.entries.length - 1] !== e) S.dirtyTimeline = true;
  }

  function setSession(snap, fromEvents) {
    if (!snap) {
      if (S.session && !fromEvents) {
        S.session = null;
        resetSession();
      }
      return;
    }
    if (!S.session || S.session.id !== snap.id) resetSession(snap.id);
    S.session = Object.assign({}, S.session && S.session.id === snap.id ? S.session : {}, snap);
    for (const e of snap.timeline || []) addEntry(e);
  }

  function applyEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.seq === 'number' && ev.seq > S.lastSeq) S.lastSeq = ev.seq;
    const d = ev.data || {};
    switch (ev.kind) {
      case 'timeline':
        addEntry(d.entry || d);
        break;
      case 'state':
        if (S.session) {
          S.session.state = d.state;
          S.session.round = d.round;
          S.session.waitingReason = d.waitingReason || null;
          if (d.state !== 'PAUSED' && d.state !== 'ERROR_RETRY' && d.state !== 'WAITING_FOR_HUMAN') S.lastError = false;
        }
        break;
      case 'pending':
        if (S.session) S.session.pending = ev.data && ev.data.text !== undefined ? ev.data : null;
        break;
      case 'verdict':
        if (S.session) S.session.lastVerdict = d;
        break;
      case 'extension':
        S.ext = Object.assign({}, S.ext || {}, d);
        break;
      case 'alert': {
        const key = ev.seq !== undefined ? ev.seq : S.alerts.length + ':' + ev.ts;
        if (!S.alertSeen.has(key)) {
          S.alertSeen.add(key);
          S.alerts.push({ level: d.level || 'info', code: d.code, message: d.message, ts: ev.ts });
          if (S.alerts.length > 20) S.alerts.shift();
          if (d.level === 'error') S.lastError = true;
          renderAlerts();
        }
        break;
      }
      default:
        break;
    }
  }

  // ---------- render ----------
  function renderPills() {
    const wsOpen = S.wsOpen;
    if (wsOpen) setPill('pill-server', 'connesso (live)', 'ok');
    else if (S.httpOk === true) setPill('pill-server', 'connesso (polling)', 'warn');
    else if (S.httpOk === false) setPill('pill-server', 'non raggiungibile', 'bad');
    else setPill('pill-server', 'connessione…', '');

    const ext = S.ext;
    if (ext && ext.connected) setPill('pill-ext', 'connessa', 'ok');
    else setPill('pill-ext', ext ? 'non connessa' : 'sconosciuta', ext ? 'bad' : '');

    if (ext && ext.connected && ext.pageState) {
      let t = PAGE_LABELS[ext.pageState] || ext.pageState;
      if (ext.reason) t += ' (' + (REASON_LABELS[ext.reason] || ext.reason) + ')';
      setPill('pill-page', t, ext.pageState === 'READY' || ext.pageState === 'GENERATING' ? 'ok' : 'warn');
    } else {
      setPill('pill-page', ext && ext.connected ? 'sconosciuta' : '–', '');
    }

    const s = S.session;
    if (s) {
      const bad = s.state === 'PAUSED' || s.state === 'ERROR_RETRY' || s.state === 'WAITING_FOR_HUMAN';
      let t = STATE_LABELS[s.state] || s.state || '–';
      if (s.waitingReason) t += ' (' + (REASON_LABELS[s.waitingReason] || s.waitingReason) + ')';
      setPill('pill-state', t, s.state === 'CLOSED' ? '' : bad ? 'warn' : 'ok');
      const max = s.config && s.config.maxRounds;
      setPill('pill-round', (s.round || 0) + (max ? ' / ' + max : ''), '');
    } else {
      setPill('pill-state', 'nessuna', '');
      setPill('pill-round', '–', '');
    }

    const banner = $('banner');
    if (!TOKEN_OK) {
      banner.hidden = false;
      banner.textContent = 'Token mancante: apri il cruscotto da http://127.0.0.1:8088/communication servito dal portale aggiornato.';
    } else if (S.httpOk === false && !S.wsOpen) {
      banner.hidden = false;
      banner.textContent =
        'Server non raggiungibile. Avvia il portale (node web-portal\\server.mjs) oppure usa /communication in QWEN4 CODE. Riprovo ogni 2 secondi.';
    } else {
      banner.hidden = true;
    }
  }

  function renderEntry(e) {
    const role = e.role;
    const wrap = el('article', { cls: 'entry ' + role });
    const head = el('div', { cls: 'entry-head' });
    let label = ROLE_LABELS[role] || String(role);
    if (role === 'web') {
      const t = S.session && S.session.target && S.session.target.label;
      label = 'IA web (' + (t || 'sito IA') + ', Brave)';
    }
    head.appendChild(el('span', { cls: 'entry-label', text: label }));
    if (role === 'web') head.appendChild(el('span', { cls: 'tag', text: 'non fidato' }));
    const meta = e.meta || {};
    if (role === 'local' && meta.status && ENTRY_STATUS[meta.status]) {
      head.appendChild(el('span', { cls: 'tag plain', text: ENTRY_STATUS[meta.status] }));
    }
    if (role === 'web' && meta.completedBy === 'manual') head.appendChild(el('span', { cls: 'tag plain', text: 'incollata a mano' }));
    const bits = [];
    if (e.round) bits.push('Round ' + e.round);
    if (e.ts) bits.push(fmtTime(e.ts));
    head.appendChild(el('span', { cls: 'entry-meta', text: bits.join(' · ') }));
    wrap.appendChild(head);

    const v = role === 'judge' ? meta.verdict : null;
    if (v && typeof v === 'object') {
      if (BAD_VERDICTS.has(v.status)) wrap.classList.add('bad');
      const conf = typeof v.confidence === 'number' ? ' · confidenza ' + v.confidence.toFixed(2) : '';
      wrap.appendChild(el('p', { cls: 'entry-label', text: 'Stato: ' + v.status + conf }));
      if (Array.isArray(v.critique) && v.critique.length) {
        const ul = el('ul');
        for (const c of v.critique) ul.appendChild(el('li', { text: String(c) }));
        wrap.appendChild(ul);
      }
      if (v.verdict_for_web_ai) {
        wrap.appendChild(el('p', { cls: 'vline' }, [el('b', { text: 'Per l\'IA web: ' }), document.createTextNode(String(v.verdict_for_web_ai))]));
      }
      if (v.next_step_for_local) {
        wrap.appendChild(el('p', { cls: 'vline' }, [el('b', { text: 'Per QWEN4 CODE: ' }), document.createTextNode(String(v.next_step_for_local))]));
      }
    } else {
      wrap.appendChild(el('pre', { cls: 'entry-body', text: String(e.text == null ? '' : e.text) }));
    }
    return wrap;
  }

  function renderTimeline() {
    const box = $('timeline');
    const empty = $('timeline-empty');
    const stick = atBottom();
    if (S.entries.length === 0) {
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    if (S.dirtyTimeline || S.renderedCount > S.entries.length) {
      for (const n of Array.from(box.querySelectorAll('.entry'))) n.remove();
      S.renderedCount = 0;
      S.dirtyTimeline = false;
    }
    if (S.renderedCount === S.entries.length) return;
    for (let i = S.renderedCount; i < S.entries.length; i++) box.appendChild(renderEntry(S.entries[i]));
    S.renderedCount = S.entries.length;
    if (stick) window.scrollTo(0, document.documentElement.scrollHeight);
  }

  function renderAlerts() {
    const box = $('alerts');
    box.textContent = '';
    box.hidden = S.alerts.length === 0;
    const names = { info: 'Info', warn: 'Avviso', error: 'Errore' };
    for (const a of S.alerts) {
      box.appendChild(
        el('div', { cls: 'alert ' + a.level }, [el('strong', { text: names[a.level] || a.level }), document.createTextNode(String(a.message || a.code || ''))])
      );
    }
  }

  function lastLocalEntry() {
    for (let i = S.entries.length - 1; i >= 0; i--) if (S.entries[i].role === 'local') return S.entries[i];
    return null;
  }

  function renderPending() {
    const s = S.session;
    const p = s && s.pending;
    const show = Boolean(s && p && p.text !== undefined && s.state === 'AWAITING_CONFIRM');
    const stick = atBottom();
    $('pending').hidden = !show;
    if (!show) {
      S.pendingTurn = null;
      return;
    }
    if (S.pendingTurn !== p.turnId) {
      S.pendingTurn = p.turnId;
      $('pend-text').value = p.text;
      if (stick) window.scrollTo(0, document.documentElement.scrollHeight);
    }
    const reds = Array.isArray(p.redactions) ? p.redactions : [];
    const ul = $('pend-redactions');
    ul.textContent = '';
    ul.hidden = reds.length === 0;
    for (const r of reds) ul.appendChild(el('li', { text: String(r.type) + ' × ' + String(r.count) }));
    const warn = $('pend-warn');
    if (reds.length) {
      warn.hidden = false;
      warn.textContent =
        'Il filtro ha mascherato dati sensibili (valori non mostrati).' + (p.mustConfirm ? ' Conferma obbligatoria: controlla il testo prima di inviare.' : '');
    } else {
      warn.hidden = true;
    }
  }

  function renderFallback() {
    const s = S.session;
    const active = s && s.state !== 'CLOSED';
    const missing = active && s.waitingReason === 'extension-missing';
    const errorState = active && S.lastError && ['PAUSED', 'ERROR_RETRY', 'WAITING_FOR_HUMAN'].includes(s.state);
    const show = Boolean(missing || errorState);
    $('fallback').hidden = !show;
    if (!show) return;
    $('fb-reason').textContent = missing
      ? 'L\'estensione di Brave non è connessa. Copia il messaggio nel sito IA, poi incolla qui la risposta.'
      : 'Si è verificato un errore. Puoi riprovare, oppure copiare il messaggio a mano e incollare la risposta.';
    const msg = (s.pending && s.pending.text) || (lastLocalEntry() || {}).text || '';
    const area = $('fb-msg');
    if (area.value !== msg) area.value = msg;
  }

  function renderClosed() {
    const s = S.session;
    const show = Boolean(s && s.state === 'CLOSED');
    $('closed').hidden = !show;
    if (!show) return;
    $('cl-path').textContent = s.summaryPath || (S.latest && S.latest.summaryPath) || 'nessuna sintesi (nessuna risposta web ricevuta)';
    $('cl-id').textContent = 'Sessione: ' + s.id;
  }

  function renderControls() {
    const s = S.session;
    const live = Boolean(s && s.state !== 'CLOSED');
    $('setup').hidden = live;
    $('controls').hidden = !live;
    if (!live) {
      renderSetupAvailability();
      return;
    }
    $('i-goal').textContent = s.goal || '';
    $('i-target').textContent = (s.target && (s.target.label || s.target.url)) || '';
    const st = s.state;
    const reachable = S.httpOk !== false;
    const hasWeb = S.entries.some((e) => e.role === 'web');
    const dis = (id, v) => {
      $(id).disabled = !reachable || S.busy || v;
    };
    const paused = st === 'PAUSED';
    $('b-pause').textContent = paused ? 'Riprendi' : 'Pausa';
    dis('b-pause', !(paused || ['DRAFTING', 'SENDING', 'WAITING_WEB', 'JUDGING', 'ERROR_RETRY'].includes(st)));
    dis('b-judge', !hasWeb || ['JUDGING', 'SYNTHESIZING'].includes(st));
    dis('b-force', !['WAITING_WEB', 'PAUSED'].includes(st));
    dis('b-retry', !['PAUSED', 'ERROR_RETRY', 'WAITING_WEB', 'WAITING_FOR_HUMAN'].includes(st));
    dis('b-probe', st === 'SYNTHESIZING');
    dis('b-picker', st === 'SYNTHESIZING');
    dis('b-inject', st === 'SYNTHESIZING');
    dis('b-close', st === 'SYNTHESIZING');
    $('b-approve').disabled = !reachable || S.busy;
    $('b-reject').disabled = !reachable || S.busy;
    $('b-manual').disabled = !reachable || S.busy;
  }

  function renderSetupAvailability() {
    $('b-start').disabled = !TOKEN_OK || S.httpOk === false || S.busy;
  }

  function render() {
    renderPills();
    renderControls();
    renderTimeline();
    renderPending();
    renderFallback();
    renderClosed();
  }

  // ---------- azioni ----------
  async function act(action, extra, msgId) {
    if (!S.session) return;
    S.busy = true;
    renderControls();
    showMsg(msgId || 'ctl-msg', '');
    try {
      const r = await api('POST', '/sessions/' + encodeURIComponent(S.session.id) + '/actions', Object.assign({ action }, extra || {}));
      if (r.session) setSession(r.session);
      return r;
    } catch (err) {
      showMsg(msgId || 'ctl-msg', err.message);
    } finally {
      S.busy = false;
      render();
    }
  }

  function turnIdForFallback() {
    const s = S.session;
    if (s && s.pending && s.pending.turnId) return s.pending.turnId;
    const l = lastLocalEntry();
    return (l && l.meta && l.meta.turnId) || (s && s.turnId) || undefined;
  }

  function bindActions() {
    $('b-pause').addEventListener('click', () => act(S.session && S.session.state === 'PAUSED' ? 'resume' : 'pause'));
    $('b-judge').addEventListener('click', () => act('judge'));
    $('b-force').addEventListener('click', () => act('force-read'));
    $('b-retry').addEventListener('click', () => act('retry'));
    $('b-probe').addEventListener('click', () => act('probe'));
    $('b-picker').addEventListener('click', () => act('picker'));
    $('b-close').addEventListener('click', () => {
      if (window.confirm('Chiudere la sessione e salvare la sintesi?')) act('close');
    });
    $('b-inject').addEventListener('click', async () => {
      const text = $('f-inject').value.trim();
      if (!text) return showMsg('ctl-msg', 'Scrivi prima un messaggio.');
      const r = await act('inject', { text });
      if (r) $('f-inject').value = '';
    });
    $('b-approve').addEventListener('click', () => {
      const p = S.session && S.session.pending;
      if (!p) return;
      act('approve', { turnId: p.turnId, text: $('pend-text').value }, 'ctl-msg');
    });
    $('b-reject').addEventListener('click', () => {
      const p = S.session && S.session.pending;
      if (!p) return;
      act('reject', { turnId: p.turnId }, 'ctl-msg');
    });
    $('b-copy').addEventListener('click', async () => {
      const area = $('fb-msg');
      try {
        await navigator.clipboard.writeText(area.value);
        showMsg('fb-copy-msg', 'Messaggio copiato negli appunti.', 'info');
      } catch {
        area.focus();
        area.select();
        showMsg('fb-copy-msg', 'Copia automatica non riuscita: il testo è selezionato, premi Ctrl+C.');
      }
    });
    $('b-manual').addEventListener('click', async () => {
      const text = $('fb-answer').value.trim();
      if (!text) return showMsg('fb-copy-msg', 'Incolla prima la risposta.');
      const r = await act('manual-answer', { turnId: turnIdForFallback(), text }, 'fb-copy-msg');
      if (r) $('fb-answer').value = '';
    });
  }

  // ---------- setup ----------
  function fillPresets() {
    const sel = $('f-target');
    const prev = sel.value;
    sel.textContent = '';
    for (const p of S.presets) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.label + (p.default ? ' (predefinito)' : '');
      sel.appendChild(o);
    }
    const c = document.createElement('option');
    c.value = '__custom';
    c.textContent = 'URL personalizzato';
    sel.appendChild(c);
    sel.value = Array.from(sel.options).some((o) => o.value === prev) ? prev : S.presets.length ? S.presets[0].id : '__custom';
    updateTargetUi();
  }

  function updateTargetUi() {
    const sel = $('f-target');
    const custom = sel.value === '__custom';
    $('f-custom-wrap').hidden = !custom;
    const link = $('open-site');
    let url = null;
    if (custom) url = safeHttps($('f-custom').value.trim());
    else {
      const p = S.presets.find((x) => x.id === sel.value);
      url = p ? safeHttps(p.url) : 'https://chat.deepseek.com/';
    }
    if (url) {
      link.href = url;
      link.removeAttribute('aria-disabled');
    } else {
      link.removeAttribute('href');
      link.setAttribute('aria-disabled', 'true');
    }
  }

  function bindSetup() {
    $('f-target').addEventListener('change', updateTargetUi);
    $('f-custom').addEventListener('input', updateTargetUi);
    $('setup-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const goal = $('f-goal').value.trim();
      if (!goal) return showMsg('setup-msg', 'Scrivi l\'obiettivo.');
      const body = {
        goal,
        maxRounds: Number($('f-rounds').value) || 6,
        verdictEvery: Math.max(0, Number($('f-every').value) || 0),
        manualConfirm: $('f-manual').checked,
        deepThink: $('f-deep').checked,
        openBrowser: false,
      };
      if ($('f-target').value === '__custom') {
        const u = safeHttps($('f-custom').value.trim());
        if (!u) return showMsg('setup-msg', 'L\'URL personalizzato deve iniziare con https://');
        body.customUrl = u;
      } else {
        body.target = $('f-target').value;
      }
      S.busy = true;
      renderSetupAvailability();
      showMsg('setup-msg', '');
      try {
        const r = await api('POST', '/sessions', body);
        setSession(r.session);
        showMsg('setup-msg', '');
      } catch (err) {
        showMsg('setup-msg', err.message);
      } finally {
        S.busy = false;
        render();
      }
    });
  }

  // ---------- WebSocket + polling ----------
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function connectWs() {
    if (!TOKEN_OK || S.ws) return;
    let ws;
    try {
      ws = new WebSocket('ws://' + location.host + '/communication/ws');
    } catch {
      scheduleWs();
      return;
    }
    S.ws = ws;
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ v: 1, type: 'hello', id: uuid(), ts: Date.now(), payload: { role: 'dashboard', token: TOKEN, version: '1.0.0' } }));
    });
    ws.addEventListener('message', (m) => {
      let msg;
      try {
        msg = JSON.parse(m.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        S.wsOpen = true;
        S.wsDelay = 1000;
        const p = msg.payload || {};
        if (p.extension) S.ext = p.extension;
        if (p.session) setSession(p.session);
        else if (S.session && S.session.state === 'CLOSED') {
          /* mantieni il riepilogo */
        } else setSession(null);
        render();
      } else if (msg.type === 'event') {
        applyEvent(msg.payload);
        render();
      }
    });
    ws.addEventListener('close', (ev) => {
      S.ws = null;
      S.wsOpen = false;
      if (ev.code === 4401) {
        S.alerts.push({ level: 'error', message: 'Token non valido: ricarica la pagina dal portale.' });
        renderAlerts();
      }
      renderPills();
      scheduleWs();
    });
    ws.addEventListener('error', () => {
      /* la close segue */
    });
  }

  function scheduleWs() {
    if (S.wsTimer) return;
    S.wsTimer = setTimeout(() => {
      S.wsTimer = null;
      connectWs();
    }, S.wsDelay);
    S.wsDelay = Math.min(S.wsDelay * 2, 10000);
  }

  async function pollOnce() {
    if (!TOKEN_OK) return;
    try {
      const st = await api('GET', '/state');
      if (st.extension) S.ext = st.extension;
      S.latest = st.latest || null;
      const wanted = new URLSearchParams(location.search).get('session');
      const active = st.active;
      if (active && (!S.session || S.session.id === active.id || S.session.state === 'CLOSED')) {
        if (!S.session || S.session.id !== active.id) setSession(active);
        else if (!S.wsOpen) S.session = Object.assign({}, S.session, active);
      } else if (!active && wanted && !S.session) {
        try {
          const r = await api('GET', '/sessions/' + encodeURIComponent(wanted));
          setSession(r.session);
        } catch {
          /* sessione sconosciuta */
        }
      }
      if (!S.wsOpen && S.session && S.session.state !== 'CLOSED') {
        const r = await api('GET', '/sessions/' + encodeURIComponent(S.session.id) + '/events?after=' + S.lastSeq);
        for (const ev of r.events || []) applyEvent(ev);
        if (typeof r.lastSeq === 'number' && r.lastSeq > S.lastSeq) S.lastSeq = r.lastSeq;
        const snap = await api('GET', '/sessions/' + encodeURIComponent(S.session.id));
        if (snap.session) setSession(snap.session);
      }
    } catch (err) {
      /* httpOk già aggiornato da api() */
      if (!(err instanceof Error) || err.message !== 'Server non raggiungibile') console.warn('poll:', err && err.message);
    }
    render();
  }

  async function loadPresets() {
    try {
      const r = await api('GET', '/presets');
      S.presets = r.presets || [];
    } catch {
      S.presets = [];
    }
    fillPresets();
  }

  async function init() {
    bindActions();
    bindSetup();
    renderPills();
    renderControls();
    await loadPresets();
    await pollOnce();
    connectWs();
    setInterval(() => {
      pollOnce();
      if (S.presets.length === 0 && S.httpOk) loadPresets();
    }, 2000);
    setInterval(() => {
      if (S.ws && S.wsOpen) S.ws.send(JSON.stringify({ v: 1, type: 'ping', id: uuid(), ts: Date.now(), payload: {} }));
    }, 25000);
  }

  init();
})();
