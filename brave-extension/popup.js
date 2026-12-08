/* Popup: all dynamic text is set via textContent (never innerHTML). */
(function () {
  'use strict';
  const Core = globalThis.Qwen4AdapterCore;
  const $ = function (id) { return document.getElementById(id); };
  const BRIDGE_FILES = ['lib/adapter-core.js', 'content/bridge.js'];
  let probeAfter = 0;
  let pickerAfter = 0;

  function say(text) { $('msg').textContent = text; }

  function bg(action, extra) {
    return chrome.runtime.sendMessage(Object.assign({ kind: 'popup', action }, extra || {}));
  }

  function hostOf(url) {
    try { return new URL(url).host; } catch (e) { return '?'; }
  }

  async function loadPresets() {
    const list = [];
    for (const id of Core.PRESET_IDS) {
      try {
        const r = await fetch(chrome.runtime.getURL('adapters/' + id + '.json'));
        const a = await r.json();
        if (Core.validateAdapter(a).length === 0) list.push(a);
      } catch (e) { /* skip unreadable preset */ }
    }
    return list;
  }

  function showResults(title, payload) {
    const out = $('out');
    const lines = [title];
    if (payload && payload.results) {
      for (const k of Object.keys(payload.results)) {
        const r = payload.results[k];
        lines.push(k + ': ' + (r && r.found ? 'trovato  ' + r.selector : 'NON trovato'));
      }
    } else if (payload) {
      lines.push('input: ' + payload.inputSelector);
      lines.push('risposta: ' + payload.responseSelector);
    }
    out.textContent = lines.join('\n');
    out.hidden = false;
  }

  async function refresh() {
    let s;
    try { s = await bg('status'); } catch (e) { s = null; }
    if (!s || !s.ok) { $('server').textContent = 'Servizio non raggiungibile'; return; }
    $('server').textContent = s.connected ? 'Connesso a 127.0.0.1:8088'
      : (s.paired ? 'Non connesso (riconnessione in corso)' : 'Non abbinato: apri il cruscotto /communication');
    $('tab').textContent = s.boundTabId == null ? 'Nessuna scheda collegata'
      : (s.adapterId || '?') + ' — ' + hostOf(s.tabUrl);
    $('page').textContent = s.pageState + (s.reason ? ' (' + s.reason + ')' : '');
    if (s.lastProbe && s.lastProbe.ts > probeAfter) { probeAfter = s.lastProbe.ts; showResults('Sonda adattatore', s.lastProbe.payload); }
    if (s.lastPicker && s.lastPicker.ts > pickerAfter) { pickerAfter = s.lastPicker.ts; showResults('Picker salvato per ' + s.lastPicker.payload.host, s.lastPicker.payload); }
  }

  async function attach() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || !tab.id || !tab.url || !/^https:\/\//i.test(tab.url)) {
      say('Scheda non supportata: serve una pagina https.');
      return;
    }
    const presets = await loadPresets();
    const preset = presets.find(function (a) { return Core.matchesUrl(a.matches, tab.url); });
    let adapterId = 'universal';
    if (preset) adapterId = preset.id;
    else {
      const origin = new URL(tab.url).origin;
      const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
      if (!granted) { say('Permesso negato per ' + hostOf(tab.url) + '.'); return; }
    }
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: BRIDGE_FILES });
    } catch (e) {
      say('Impossibile iniettare il bridge in questa pagina.');
      return;
    }
    const r = await bg('bind', { tabId: tab.id, adapterId });
    say(r && r.ok ? 'Scheda collegata (' + adapterId + ').' : 'Collegamento non riuscito: ' + (r && r.error ? r.error : 'errore'));
    refresh();
  }

  $('attach').addEventListener('click', function () { attach().catch(function () { say('Errore durante il collegamento.'); }); });
  $('picker').addEventListener('click', async function () {
    const r = await bg('picker');
    say(r && r.ok ? 'Picker avviato: torna alla pagina e clicca il campo di scrittura, poi l’ultima risposta.' : 'Nessuna scheda collegata.');
  });
  $('probe').addEventListener('click', async function () {
    probeAfter = Date.now();
    const r = await bg('probe');
    say(r && r.ok ? 'Sonda inviata, attendo il risultato…' : 'Nessuna scheda collegata.');
  });

  refresh();
  setInterval(refresh, 1500);
})();
