// Sicurezza del portale: Host/Origin, token di sessione, origin dell'estensione (PROTOCOL.md §2).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

export function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** ID estensione Chromium: SHA-256(DER SPKI) -> primi 16 byte -> hex -> 0-f mappato in a-p. */
export function extensionIdFromPublicKey(base64Der) {
  const der = Buffer.from(String(base64Der || ''), 'base64');
  const hex = crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex');
  let id = '';
  for (const ch of hex) id += String.fromCharCode('a'.charCodeAt(0) + parseInt(ch, 16));
  return id;
}

export function loadExtensionOrigin(manifestPath) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof manifest?.key !== 'string' || !manifest.key.trim()) return null;
    return `chrome-extension://${extensionIdFromPublicKey(manifest.key.trim())}`;
  } catch {
    return null;
  }
}

export function isLocalHost(hostHeader) {
  return typeof hostHeader === 'string' && LOCAL_HOST_RE.test(hostHeader.trim());
}

/** Ritorna 'local' | 'extension' | null in base all'header Origin. */
export function classifyOrigin(origin, localPort, extensionOrigin = null) {
  if (typeof origin !== 'string') return null;
  if (
    origin === `http://127.0.0.1:${localPort}` ||
    origin === `http://localhost:${localPort}` ||
    origin === `http://[::1]:${localPort}`
  ) {
    return 'local';
  }
  if (extensionOrigin && origin === extensionOrigin) return 'extension';
  return null;
}

/** Guardia per OGNI richiesta HTTP. Ritorna null se ok, altrimenti { status, error }. */
export function guardRequest(req, { extensionOrigin = null } = {}) {
  if (!isLocalHost(req.headers?.host)) return { status: 403, error: 'Host non consentito' };
  const method = String(req.method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(method)) return null;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    return classifyOrigin(origin, req.socket?.localPort, extensionOrigin) ? null : { status: 403, error: 'Origin non consentito' };
  }
  const site = req.headers['sec-fetch-site'];
  if (site === undefined || site === 'same-origin' || site === 'none') return null;
  return { status: 403, error: 'Richiesta cross-site rifiutata' };
}

/** Guardia per l'upgrade WebSocket: Host locale + Origin obbligatorio e ammesso. Ritorna { kind } o { status, error }. */
export function guardUpgrade(req, { extensionOrigin = null } = {}) {
  if (!isLocalHost(req.headers?.host)) return { status: 403, error: 'Host non consentito' };
  const kind = classifyOrigin(req.headers.origin, req.socket?.localPort, extensionOrigin);
  if (!kind) return { status: 403, error: 'Origin non consentito' };
  return { kind };
}

export function writeTokenFile(runtimeDir, token) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const file = path.join(runtimeDir, 'comm-token');
  fs.writeFileSync(file, token, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows: ACL ereditate dalla cartella */
  }
  return file;
}
