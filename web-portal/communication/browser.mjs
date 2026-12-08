// Apertura di Brave senza shell: solo URL http/https validati.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BRAVE_REL = path.join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');

export function findBrave(env = process.env, existsFn = fs.existsSync) {
  const candidates = [
    env.QWEN4_BRAVE_PATH,
    env.ProgramFiles && path.join(env.ProgramFiles, BRAVE_REL),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], BRAVE_REL),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, BRAVE_REL),
  ].filter(Boolean);
  return candidates.find((c) => existsFn(c)) || null;
}

export function openInBrave(urls, { spawnFn = spawn, env = process.env, existsFn = fs.existsSync } = {}) {
  const list = Array.isArray(urls) ? urls : [urls];
  if (!list.length) throw new Error('Nessun URL da aprire');
  const safe = list.map((raw) => {
    let u;
    try {
      u = new URL(String(raw));
    } catch {
      throw new Error('URL non valido');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Schema URL non consentito');
    return u.href;
  });
  const exe = findBrave(env, existsFn);
  if (!exe) throw new Error('Brave non trovato (imposta QWEN4_BRAVE_PATH)');
  const child = spawnFn(exe, safe, { detached: true, stdio: 'ignore', shell: false });
  child?.on?.('error', () => {});
  child?.unref?.();
  return { exe, urls: safe };
}
