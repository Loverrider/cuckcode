#!/usr/bin/env node
// Repo hygiene check (no dependencies). Fails if a tracked file is a binary/model, lives in a build or
// runtime folder, is too large, or contains personal markers or secret-looking strings.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const FORBIDDEN_EXT = new Set(['.exe', '.dll', '.gguf', '.bin', '.zip', '.7z', '.tar', '.wav']);
const FORBIDDEN_DIRS = ['node_modules', 'models', 'llama.cpp', 'whisper', 'workspace', 'dist', 'release', 'artifacts', '.runtime'];
const MAX_BYTES = 5 * 1024 * 1024;
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4']);

// Built from pieces so this file never matches itself.
const PERSONAL = [
  ['ces', 'ar'].join(''),
  'val' + 'ut1',
  'mdma' + 'Service',
  'spoo' + 'fer',
].map((s) => ({ name: 'personal marker "' + s + '"', re: new RegExp(s, 'i') }));

const SECRETS = [
  { name: 'private key block', re: new RegExp('-----BEGIN (RSA|EC|OPENSSH) PRIVATE ' + 'KEY-----') },
  { name: 'GitHub token', re: new RegExp('gh' + 'p_[A-Za-z0-9]{36}') },
  { name: 'GitHub fine-grained token', re: new RegExp('github' + '_pat_') },
  { name: 'API key (sk-)', re: new RegExp('s' + 'k-[A-Za-z0-9]{20,}') },
  { name: 'AWS access key', re: new RegExp('AK' + 'IA[0-9A-Z]{16}') },
  { name: 'Slack token', re: new RegExp('xo' + 'x[bp]-') },
];

// The secret redaction filter, its protocol doc and its tests must contain secret-shaped patterns and
// obviously fake fixtures by design. Only the SECRET checks are skipped for them; personal markers still apply.
const SECRET_ALLOWLIST = new Set([
  'web-portal/communication/secret-filter.mjs',
  'web-portal/communication/PROTOCOL.md',
  'web-portal/communication/test/secret-filter.test.mjs',
]);

let files;
try {
  files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
} catch {
  console.error('check-hygiene: not a git repository (or git unavailable); cannot list tracked files.');
  process.exit(2);
}

const offenders = [];
const add = (file, why) => offenders.push(file + ': ' + why);

for (const file of files) {
  const parts = file.split('/');
  const dir = parts.slice(0, -1);
  const hit = FORBIDDEN_DIRS.find((d) => dir.includes(d));
  if (hit) add(file, 'inside forbidden folder "' + hit + '/"');

  const ext = path.extname(file).toLowerCase();
  if (FORBIDDEN_EXT.has(ext)) add(file, 'forbidden extension ' + ext);

  let size;
  try {
    size = statSync(file).size;
  } catch {
    continue; // tracked but deleted in working tree
  }
  if (size > MAX_BYTES) add(file, 'larger than 5 MB (' + (size / 1048576).toFixed(1) + ' MB)');
  if (size > MAX_BYTES || BINARY_EXT.has(ext) || FORBIDDEN_EXT.has(ext)) continue;

  const buf = readFileSync(file);
  if (buf.subarray(0, 8000).includes(0)) continue; // binary content
  const text = buf.toString('utf8');
  const checks = SECRET_ALLOWLIST.has(file) ? PERSONAL : [...PERSONAL, ...SECRETS];
  for (const { name, re } of checks) {
    if (re.test(text)) add(file, 'contains ' + name);
  }
}

console.log('check-hygiene: ' + files.length + ' tracked files checked, ' + offenders.length + ' problem(s).');
if (offenders.length) {
  for (const o of offenders) console.error('  - ' + o);
  process.exit(1);
}
