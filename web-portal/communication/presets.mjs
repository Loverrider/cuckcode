// Preset dei siti IA letti da brave-extension/adapters/*.json (PROTOCOL.md §3, §9).
import fs from 'node:fs';
import path from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class TargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TargetError';
    this.status = 400;
  }
}

export function loadPresets(adaptersDir) {
  let files = [];
  try {
    files = fs.readdirSync(adaptersDir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
  } catch {
    return [];
  }
  const presets = [];
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(adaptersDir, file), 'utf8'));
    } catch {
      console.warn(`[communication] adattatore ignorato (JSON non valido): ${file}`);
      continue;
    }
    if (!data || typeof data.url !== 'string' || !data.url || !ID_RE.test(String(data.id || ''))) continue;
    presets.push({
      id: data.id,
      label: String(data.label || data.id),
      url: data.url,
      default: data.default === true,
      group: typeof data.group === 'string' ? data.group : 'web',
    });
  }
  return [...presets.filter((p) => p.default), ...presets.filter((p) => !p.default)];
}

/** Legge un adattatore per id (anche `universal`). Ritorna l'oggetto oppure null. */
export function getAdapter(adaptersDir, id) {
  const key = String(id || '').toLowerCase();
  if (!ID_RE.test(key)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(adaptersDir, `${key}.json`), 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function isLoopback(hostname) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase()) || /^127\./.test(hostname);
}

function validateCustomUrl(raw, env) {
  if (typeof raw !== 'string') throw new TargetError('customUrl deve essere una stringa');
  const value = raw.trim();
  if (value.length > 2048) throw new TargetError('customUrl troppo lungo (max 2048)');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TargetError('customUrl non valido');
  }
  if (url.username || url.password) throw new TargetError('customUrl non può contenere credenziali');
  const allowLocal = env.QWEN4_COMM_ALLOW_LOCAL_TARGET === '1';
  if (isLoopback(url.hostname)) {
    if (!allowLocal) throw new TargetError('customUrl locale non consentito');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TargetError('customUrl: schema non consentito');
  } else if (url.protocol !== 'https:') {
    throw new TargetError('customUrl deve usare https');
  }
  return url;
}

/** Risolve il sito bersaglio. Lancia TargetError (status 400) se non valido. */
export function resolveTarget({ target, customUrl } = {}, adaptersDir, env = process.env) {
  if (customUrl !== undefined && customUrl !== null && customUrl !== '') {
    const url = validateCustomUrl(customUrl, env);
    return { id: 'custom', label: url.host, url: url.href, adapterId: 'universal' };
  }
  if (target !== undefined && target !== null && typeof target !== 'string') throw new TargetError('target deve essere una stringa');
  const id = String(target || 'deepseek').trim().toLowerCase();
  const preset = loadPresets(adaptersDir).find((p) => p.id === id);
  if (!preset) throw new TargetError(`Preset sconosciuto o non disponibile: ${id.slice(0, 40)}`);
  return { id: preset.id, label: preset.label, url: preset.url, adapterId: preset.id };
}
