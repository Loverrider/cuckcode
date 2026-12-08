// Filtro anti-esfiltrazione (PROTOCOL.md §8): ogni testo diretto a Brave passa da qui.
import os from 'node:os';

const SECRET_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH(?!OR))/i;
const ENV_LINE_RE = /^([ \t]*(?:export[ \t]+|set[ \t]+)?)([A-Za-z_][A-Za-z0-9_.-]*)([ \t]*=[ \t]*)([^\r\n]*)$/gm;
const NON_SECRET_VALUE_RE = /^(true|false|null|none|undefined|\d{1,5})$/i;
const REFERENCE_VALUE_RE = /^(\$\{?[A-Za-z_]|%[A-Za-z_][A-Za-z0-9_]*%$|process\.env\b|os\.environ\b|os\.getenv\b|getenv\b|env\.)/i;
const CALL_VALUE_RE = /^[A-Za-z_][\w.]*\(.*\)\s*;?$/;

const TOKEN_PATTERNS = [
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai_key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['slack_token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['stripe_key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ['huggingface_token', /\bhf_[A-Za-z0-9]{30,}/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g],
];

const SECRET_ASSIGN_RE =
  /(?<![A-Za-z])(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)(["']?[ \t]*[:=][ \t]*["']?)([^\s"',;]{8,})/gi;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function homeRegex(homeDir) {
  if (typeof homeDir !== 'string' || homeDir.length < 3) return null;
  const parts = homeDir.split(/[\\/]+/);
  const body = parts.map(escapeRegExp).join('[\\\\/]+');
  return new RegExp(`${body}(?![\\w.-])`, 'gi');
}

function looksLikeReference(value) {
  const v = value.replace(/^["'`]|["'`]$/g, '').trim();
  return !v || v.startsWith('[REDACTED') || NON_SECRET_VALUE_RE.test(v) || REFERENCE_VALUE_RE.test(v) || CALL_VALUE_RE.test(v);
}

export function redactSecrets(text, { homeDir = os.homedir() } = {}) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  const counts = new Map();
  const hit = (type) => counts.set(type, (counts.get(type) || 0) + 1);

  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => {
    hit('private_key');
    return '[REDACTED:private_key]';
  });

  out = out.replace(ENV_LINE_RE, (m, prefix, key, eq, value) => {
    if (!SECRET_KEY_RE.test(key)) return m;
    if (/^(OLD)?PWD$/.test(key) && /^([A-Za-z]:[\\/]|\/)/.test(value.trim())) return m;
    if (looksLikeReference(value)) return m;
    hit('env_secret');
    return `${prefix}${key}${eq}[REDACTED:env_secret]`;
  });

  out = out.replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"'<>]+):([^\s/@"'<>]+)@/gi, (m, scheme) => {
    hit('url_credentials');
    return `${scheme}[REDACTED:url_credentials]@`;
  });

  for (const [type, re] of TOKEN_PATTERNS) {
    out = out.replace(re, () => {
      hit(type);
      return `[REDACTED:${type}]`;
    });
  }

  out = out.replace(/\b([Bb]earer|Token)([ \t]+)([A-Za-z0-9._~+/=-]{20,})/g, (m, word, space) => {
    hit('bearer_token');
    return `${word}${space}[REDACTED:bearer_token]`;
  });

  out = out.replace(SECRET_ASSIGN_RE, (m, key, sep, value) => {
    if (looksLikeReference(value)) return m;
    hit('secret_assignment');
    return `${key}${sep}[REDACTED:secret_assignment]`;
  });

  const homeRe = homeRegex(homeDir);
  if (homeRe) {
    out = out.replace(homeRe, () => {
      hit('home_path');
      return '%USERPROFILE%';
    });
  }

  const findings = [...counts.entries()].map(([type, count]) => ({ type, count }));
  const secretTotal = findings.filter((f) => f.type !== 'home_path').reduce((n, f) => n + f.count, 0);
  const mustConfirm = (counts.get('private_key') || 0) > 0 || (counts.get('env_secret') || 0) >= 2 || secretTotal >= 3;
  return { text: out, findings, mustConfirm };
}
