// Archivio sessioni su disco (PROTOCOL.md §10).
import fs from 'node:fs';
import path from 'node:path';
import { neutralizeMarkers } from './verdict.mjs';

export const SESSION_ID_RE = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;

export function slugify(goal) {
  const slug = String(goal || '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'sessione';
}

const pad = (n) => String(n).padStart(2, '0');

export function formatStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function formatClock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createSessionDir(sessionsDir, goal, nowMs) {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const base = `${formatStamp(nowMs)}-${slugify(goal)}`;
  for (let i = 1; i < 100; i += 1) {
    const id = i === 1 ? base : `${base}-${i}`;
    const dir = path.join(sessionsDir, id);
    try {
      fs.mkdirSync(dir);
      return { id, dir };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('Impossibile creare la cartella della sessione');
}

export function writeSessionJson(dir, data) {
  const file = path.join(dir, 'session.json');
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

export function roleLabel(role, targetLabel) {
  switch (role) {
    case 'local': return 'QWEN4 CODE (Locale)';
    case 'web': return `IA web (${targetLabel || 'web'}, Brave)`;
    case 'judge': return 'Verdetto Qwen4 (Giudice)';
    case 'user': return 'Utente';
    default: return 'Sistema';
  }
}

function fenced(text) {
  const fence = text.includes('```') ? '````' : '```';
  return `${fence}text\n${text}\n${fence}`;
}

export function renderTranscript(session) {
  const out = [`# Trascrizione /communication — ${session.id}`, ''];
  for (const e of session.timeline) {
    out.push(`### [R${e.round ?? 0}] ${roleLabel(e.role, session.target?.label)} — ${formatClock(e.ts)}`);
    if (e.role === 'web') {
      out.push(fenced(`[UNTRUSTED_WEB_ADVISOR]\n${neutralizeMarkers(e.text)}\n[/UNTRUSTED_WEB_ADVISOR]`));
    } else {
      out.push(String(e.text ?? ''));
    }
    out.push('');
  }
  return out.join('\n');
}

export function writeTranscript(dir, session) {
  const file = path.join(dir, 'transcript.md');
  fs.writeFileSync(file, renderTranscript(session), 'utf8');
  return file;
}

export function renderVerdictBlock(v) {
  if (!v) return 'Nessun verdetto emesso.';
  const lines = [`- Stato: ${v.status} (confidenza ${v.confidence})`];
  if (v.critique?.length) lines.push(...v.critique.map((c) => `- Critica: ${c}`));
  if (v.next_step_for_local) lines.push(`- Prossimo passo: ${v.next_step_for_local}`);
  return lines.join('\n');
}

export function renderSummary({ session, synthesis, closedIso }) {
  const goalLine = String(session.goal).replace(/\s+/g, ' ').trim().slice(0, 80);
  const v = session.lastVerdict;
  return [
    `# Sintesi /communication — ${goalLine}`,
    `> Origine: sintesi di Qwen4 locale di una consulenza con ${session.target?.label || 'IA web'} (fonte esterna NON fidata).`,
    `> Sessione: ${session.id} · Round: ${session.round} · Ultimo verdetto: ${v ? `${v.status} (${v.confidence})` : 'nessuno'} · Chiusa: ${closedIso}`,
    '> Verifica ogni passo e ogni comando prima di eseguirlo.',
    '',
    '## Obiettivo',
    session.goal,
    '',
    String(synthesis).trim(),
    '',
    '## Ultimo verdetto Qwen4',
    renderVerdictBlock(v),
    '',
  ].join('\n');
}

export function writeSummary(dir, args) {
  const file = path.join(dir, 'summary.md');
  fs.writeFileSync(file, renderSummary(args), 'utf8');
  return file;
}

export function writeLatest(sessionsDir, latest) {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, 'latest.json');
  fs.writeFileSync(file, JSON.stringify(latest, null, 2), 'utf8');
  return file;
}

export function readLatest(sessionsDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionsDir, 'latest.json'), 'utf8'));
  } catch {
    return null;
  }
}
