// Mode metadata + slash command catalogue (pure; used by main and renderer).
import type { Mode } from './types';

export interface ModeMeta {
  id: Mode;
  label: string;
  slash: string;
  /** One-line Italian description for menus. */
  description: string;
  /** Write tools and mutating commands are blocked. */
  readOnly: boolean;
}

export const MODES: readonly ModeMeta[] = [
  { id: 'code', label: 'Code', slash: '/code', description: 'Coding interattivo con approvazione dei tool', readOnly: false },
  { id: 'goal', label: 'Goal', slash: '/goal', description: 'Autonomo multi-ciclo con checklist e auto-audit', readOnly: false },
  { id: 'no-question', label: 'No-Question', slash: '/no-question', description: 'Esegue in autonomia adattandosi al contesto senza fare domande', readOnly: false },
  { id: 'plan', label: 'Plan', slash: '/plan', description: 'Pianifica in sola lettura, poi /approve', readOnly: true },
  { id: 'ask', label: 'Ask', slash: '/ask', description: 'Domande sulla codebase, sola lettura', readOnly: true },
  { id: 'review', label: 'Review', slash: '/review', description: 'Revisione codice e sicurezza, sola lettura', readOnly: true },
  { id: 'debug', label: 'Debug', slash: '/debug', description: 'Riproduci, causa radice, fix minimo, verifica', readOnly: false },
  { id: 'grill', label: 'Grill-me', slash: '/grill-me', description: 'Intervista sui requisiti prima di scrivere codice', readOnly: true },
  { id: 'boost', label: 'Boost', slash: '/boost', description: 'Thinking ON, analisi profonda e verifica rigorosa', readOnly: false },
] as const;

export function modeMeta(mode: Mode): ModeMeta {
  return MODES.find((m) => m.id === mode) ?? MODES[0];
}

export interface SlashCommand {
  cmd: string;
  args: string;
  description: string;
}

/** Coding with deep thinking + rigorous verification is the default: no /code, /boost, /think, /auto.
 *  Chats auto-save: no /save, /resume. Mode commands are one-shot (the next message is normal coding again). */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { cmd: '/goal', args: '[--entro HH:MM | --ore N] <obiettivo>', description: 'Lavora in autonomia anche tutta la notte: checklist, recupero errori, checkpoint git e report finale' },
  { cmd: '/no-question', args: '<richiesta>', description: 'Esegue in autonomia adattandosi al contesto, senza fare domande' },
  { cmd: '/plan', args: '<task>', description: 'Prepara un piano senza modificare nulla, poi /approve' },
  { cmd: '/approve', args: '', description: 'Esegui il piano appena preparato' },
  { cmd: '/ask', args: '<domanda>', description: 'Domanda sulla codebase, senza modifiche' },
  { cmd: '/review', args: '[cosa — default: modifiche non committate]', description: 'Revisione di codice e sicurezza con verdetto, senza modifiche' },
  { cmd: '/debug', args: '<problema>', description: 'Riproduci, trova la causa radice, fix minimo, verifica' },
  { cmd: '/grill-me', args: '[tema]', description: 'Intervista sui requisiti prima di scrivere codice' },
  { cmd: '/remember', args: '<nota>', description: 'Salva una preferenza, decisione o fatto nella memoria persistente' },
  { cmd: '/init', args: '', description: 'Esplora il progetto, verifica i comandi reali e scrive CUCK.md (memoria di progetto)' },
  { cmd: '/compact', args: '[tema]', description: 'Compatta subito il contesto, con attenzione al tema indicato' },
  { cmd: '/status', args: '', description: 'Mostra modello, contesto, velocità, modalità, checklist e memoria di progetto' },
  { cmd: '/report', args: '', description: 'Mostra l’ultimo report del /goal di questo progetto' },
  { cmd: '/clear', args: '', description: 'Nuova chat nello stesso progetto' },
  { cmd: '/stop', args: '', description: 'Ferma subito l’agente' },
] as const;

/** Commands kept only for compatibility: they no longer do anything because the behaviour is automatic. */
export const RETIRED_COMMANDS: Readonly<Record<string, string>> = {
  '/think': 'Il ragionamento profondo è sempre attivo.',
  '/auto': 'L’esecuzione diretta senza approvazione è sempre attiva con accesso completo al PC.',
  '/save': 'Le chat si salvano da sole.',
  '/resume': 'Apri una chat dalla barra laterale.',
};

export interface ParsedSlash {
  cmd: string;
  args: string;
}

/** Set of all recognized slash commands (active, mode aliases, and retired) eligible for mid-message matching. */
export const KNOWN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  ...SLASH_COMMANDS.map((c) => c.cmd),
  ...MODES.map((m) => m.slash),
  '/grill',
  ...Object.keys(RETIRED_COMMANDS),
]);

function removeToken(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!before.trim()) return after.trim();
  if (!after.trim()) return before.trim();
  const hasNewline = /[\r\n]/.test(before.slice(-1) + after.slice(0, 1));
  if (hasNewline) return `${before.replace(/[ \t]+$/, '')}${after.replace(/^[ \t]+/, '')}`.trim();
  return `${before.replace(/[ \t]+$/, '')} ${after.replace(/^[ \t]+/, '')}`.trim();
}

/**
 * Parses a slash command at the start of `input` (any `/cmd`) OR a known slash command anywhere
 * in `input` bounded by start/whitespace and outside inline/fenced code blocks.
 * Never matches paths (`src/plan/index.ts`, `/usr/bin/env`) or URLs (`https://site.com/plan`).
 */
export function parseSlash(input: string): ParsedSlash | null {
  const text = input.trim();
  if (!text) return null;

  // 1. Start-of-message command (matches both known and unknown commands so typos get a helpful warning).
  const lead = /^(\/[a-z][a-z-]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (lead) {
    return { cmd: lead[1].toLowerCase(), args: (lead[2] ?? '').trim() };
  }

  // 2. Known command anywhere in the message outside fenced/inline code blocks, bounded by whitespace.
  let i = 0;
  let inFence: string | null = null;
  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      const rest = text.slice(i);
      const fm = /^[ \t]*(```+|~~~+)/.exec(rest);
      if (fm) {
        const marker = fm[1].slice(0, 3);
        if (!inFence) inFence = marker;
        else if (inFence === marker) inFence = null;
        const nl = text.indexOf('\n', i);
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
    }
    if (inFence) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    // Skip inline backtick spans (`...`)
    if (text[i] === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const close = text.indexOf('`'.repeat(ticks), i + ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    // Check for whitespace-bounded /command token
    if (text[i] === '/' && (i === 0 || /\s/.test(text[i - 1]))) {
      const m = /^(\/[a-z][a-z-]*)(?=\s|$)/i.exec(text.slice(i));
      if (m) {
        const cmd = m[1].toLowerCase();
        if (KNOWN_SLASH_COMMANDS.has(cmd)) {
          return { cmd, args: removeToken(text, i, i + m[1].length) };
        }
        i += m[1].length;
        continue;
      }
    }
    i++;
  }
  return null;
}

/** Maps a slash command to a mode, or null if it is not a mode command. */
export function modeFromSlash(cmd: string): Mode | null {
  const found = MODES.find((m) => m.slash === cmd);
  if (found) return found.id;
  if (cmd === '/grill') return 'grill';
  return null;
}
