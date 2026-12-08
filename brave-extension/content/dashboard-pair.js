/*
 * Runs ONLY on http://127.0.0.1:8088/communication* and http://localhost:8088/communication*
 * (see manifest). Hands the session token from the dashboard <meta> to the service worker.
 * The token is never logged and never written anywhere by this script.
 */
(function () {
  'use strict';
  var PLACEHOLDER = '__QWEN4_COMM_TOKEN__';
  try {
    document.documentElement.dataset.qwen4Extension = '1';
    var meta = document.querySelector('meta[name="qwen4-comm-token"]');
    var token = meta ? String(meta.getAttribute('content') || '').trim() : '';
    if (!token || token === PLACEHOLDER) return;
    var p = chrome.runtime.sendMessage({ kind: 'pair', token: token });
    if (p && typeof p.catch === 'function') p.catch(function () { /* worker asleep or reloaded: next load re-pairs */ });
  } catch (e) { /* extension context invalidated */ }
})();
