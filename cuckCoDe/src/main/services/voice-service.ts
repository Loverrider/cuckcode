// Offline voice dictation service: whisper.cpp CPU transcription + fast Qwen4 dictation cleanup (Antigravity-style).
// Electron-free: dependencies are injected for clean unit testing.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { VoiceStatus, VoiceTranscribeResult } from '../../shared/types';
import { streamChat } from '../agent/llm-client';
import { splitThink } from '../agent/thinking';

const MAX_WAV_BYTES = 25 * 1024 * 1024;
const WHISPER_TIMEOUT_MS = 60_000;
const CORRECT_TIMEOUT_MS = 12_000;

export type WhisperRunner = (exe: string, args: string[], timeoutMs: number) => Promise<string>;
export type CorrectorFn = (raw: string, hints: readonly string[], signal: AbortSignal) => Promise<string>;

export interface VoiceServiceOptions {
  getQwenRoot(): string | null;
  getServerUrl(): string;
  getModelAlias?(): string | null;
  isServerOnline(): boolean;
  isAgentBusy(): boolean;
  /** Optional vocabulary hints (active project name + top file names). */
  getContextHints?(): Promise<string[]>;
  whisperRunner?: WhisperRunner;
  corrector?: CorrectorFn;
}

const SILENCE_ARTIFACT_RE =
  /^\s*(?:\[?(?:blank_audio|musica|music|silenzio|applausi|risate|sottotitoli[^\]]*|suono[^\]]*)\]?|\((?:musica|music|silenzio|applausi)\)|[.\s,!?-]+)\s*$/i;

const TECH_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\btypescript\b/gi, 'TypeScript'],
  [/\bjavascript\b/gi, 'JavaScript'],
  [/\bpowershell\b/gi, 'PowerShell'],
  [/\bgithub\b/gi, 'GitHub'],
  [/\bobsidian\b/gi, 'Obsidian'],
  [/\belectron\b/gi, 'Electron'],
  [/\bjson\b/gi, 'JSON'],
  [/\bhtml\b/gi, 'HTML'],
  [/\bcss\b/gi, 'CSS'],
  [/\bapi\b/gi, 'API'],
  [/\buac\b/gi, 'UAC'],
  [/\bsql\b/gi, 'SQL'],
  [/\bllm\b/gi, 'LLM'],
  [/\bui\b/gi, 'UI'],
  [/\bux\b/gi, 'UX'],
  [/\bqwen\s*4\b/gi, 'Qwen4'],
  [/\bcuck\s*code\b/gi, 'cuckCoDe'],
];

/** Removes Whisper non-speech artifacts, collapses whitespace and normalizes common tech terms. */
export function cleanWhisperOutput(raw: string): string {
  const lines = String(raw ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*-->\s*\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/g, '').trim())
    .filter((l) => l && !SILENCE_ARTIFACT_RE.test(l));
  let text = lines
    .join(' ')
    .replace(/\[(?:BLANK_AUDIO|Musica|Music|Silenzio|Sottotitoli[^\]]*)\]/gi, ' ')
    .replace(/\((?:musica|music|silenzio)\)/gi, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  for (const [re, rep] of TECH_REPLACEMENTS) text = text.replace(re, rep);
  if (text && /^[a-zàèéìòù]/.test(text)) text = text[0].toUpperCase() + text.slice(1);
  return text;
}

const CORRECTION_SYSTEM_PROMPT = [
  'Sei un correttore automatico di dettatura vocale per un programmatore.',
  'Ricevi una trascrizione vocale grezza in italiano (spesso con termini informatici in inglese, comandi slash o nomi di file).',
  'Restituisci ESCLUSIVAMENTE il testo corretto e pronto da inviare in chat:',
  '- Correggi punteggiatura, maiuscole, accenti, refusi fonetici e termini tecnici/informatici (es. "punto ts" -> ".ts", "slash goal" -> "/goal").',
  '- Rimuovi intercalari involontari e false partenze evidenti ("ehm", ripetizioni balbettate), mantenendo intatti tono, significato e tutte le richieste dell’utente.',
  '- NON rispondere mai al contenuto del messaggio, NON aggiungere commenti, NON racchiudere tra virgolette.',
].join('\n');

const defaultWhisperRunner: WhisperRunner = (exe, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd: path.dirname(exe) }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.trim() || err.message));
      resolve(String(stdout));
    });
  });

function detectEngine(qwenRoot: string | null): VoiceStatus {
  if (!qwenRoot) {
    return { available: false, enginePath: null, modelPath: null, modelName: null, reason: 'Cartella QWEN4 non trovata.' };
  }
  const dir = path.join(qwenRoot, 'whisper');
  const exe = path.join(dir, 'whisper-cli.exe');
  if (!fs.existsSync(exe)) {
    return { available: false, enginePath: null, modelPath: null, modelName: null, reason: `whisper-cli.exe non trovato in ${dir}.` };
  }
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => /^ggml-.*\.bin$/i.test(f));
  } catch {
    entries = [];
  }
  // Prefer small/medium quantized models, fall back to base/tiny
  const rank = (name: string) => {
    const low = name.toLowerCase();
    if (low.includes('small')) return 0;
    if (low.includes('medium')) return 1;
    if (low.includes('base')) return 2;
    if (low.includes('tiny')) return 3;
    return 4;
  };
  entries.sort((a, b) => rank(a) - rank(b));
  const model = entries[0] ?? null;
  if (!model) {
    return { available: false, enginePath: exe, modelPath: null, modelName: null, reason: `Nessun modello ggml-*.bin trovato in ${dir}.` };
  }
  return {
    available: true,
    enginePath: exe,
    modelPath: path.join(dir, model),
    modelName: model,
    reason: null,
  };
}

export class VoiceService {
  private readonly runWhisper: WhisperRunner;

  constructor(private readonly opts: VoiceServiceOptions) {
    this.runWhisper = opts.whisperRunner ?? defaultWhisperRunner;
  }

  getStatus(): VoiceStatus {
    return detectEngine(this.opts.getQwenRoot());
  }

  async transcribe(
    wavBase64: string,
    options: { lang?: 'it' | 'en' | 'auto'; correct?: boolean } = {},
  ): Promise<VoiceTranscribeResult> {
    const started = Date.now();
    const status = this.getStatus();
    if (!status.available || !status.enginePath || !status.modelPath) {
      throw new Error(status.reason ?? 'Dettatore vocale offline non configurato.');
    }
    if (typeof wavBase64 !== 'string' || wavBase64.length === 0) throw new Error('Audio vuoto.');
    const buf = Buffer.from(wavBase64, 'base64');
    if (buf.length < 44 || buf.length > MAX_WAV_BYTES) throw new Error('Audio non valido o troppo lungo (max 25 MB).');
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Formato audio non valido: richiesto PCM WAV.');
    }

    const hints = (await this.opts.getContextHints?.().catch(() => [])) ?? [];
    const lang = options.lang === 'en' || options.lang === 'auto' ? options.lang : 'it';
    const tmp = path.join(os.tmpdir(), `cuck-voice-${randomBytes(6).toString('hex')}.wav`);
    let rawStdout = '';
    try {
      await fsp.writeFile(tmp, buf);
      const threads = String(Math.max(2, Math.min(8, os.cpus().length - 2 || 4)));
      const promptHint = ['cuckCoDe, Qwen4, Vault, TypeScript, PowerShell, Git, JSON', ...hints.slice(0, 12)].join(', ');
      const args = ['-m', status.modelPath, '-f', tmp, '-l', lang, '-t', threads, '-nt', '-np', '--prompt', promptHint];
      rawStdout = await this.runWhisper(status.enginePath, args, WHISPER_TIMEOUT_MS);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }

    const rawText = cleanWhisperOutput(rawStdout);
    if (!rawText) {
      return { rawText: '', text: '', corrected: false, durationMs: Date.now() - started };
    }

    let finalText = rawText;
    let corrected = false;
    // Skip LLM correction if disabled, server offline, or agent is occupying the single llama-server slot (-np 1).
    if (options.correct !== false && this.opts.isServerOnline() && !this.opts.isAgentBusy()) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), CORRECT_TIMEOUT_MS);
        try {
          const candidate = this.opts.corrector
            ? await this.opts.corrector(rawText, hints, ctl.signal)
            : await this.correctWithQwen(rawText, hints, ctl.signal);
          const trimmed = candidate.replace(/^["«“]+|["»”]+$/g, '').trim();
          // Guardrail: reject empty or hallucinated answers that expand way past the dictation length
          if (trimmed && trimmed.length <= Math.max(rawText.length * 2.2, rawText.length + 120)) {
            finalText = trimmed;
            corrected = trimmed !== rawText;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        /* fallback gracefully to deterministic cleaned transcript */
      }
    }

    return { rawText, text: finalText, corrected, durationMs: Date.now() - started };
  }

  private async correctWithQwen(raw: string, hints: readonly string[], signal: AbortSignal): Promise<string> {
    const vocab = hints.length ? `\nContesto progetto / file noti: ${hints.slice(0, 16).join(', ')}` : '';
    const res = await streamChat({
      baseUrl: this.opts.getServerUrl(),
      model: this.opts.getModelAlias?.() ?? null,
      messages: [
        { role: 'system', content: CORRECTION_SYSTEM_PROMPT + vocab },
        { role: 'user', content: `Correggi questa dettatura vocale:\n${raw}` },
      ],
      thinking: false,
      nCtx: null,
      promptTokens: 0,
      maxTokens: Math.min(700, Math.max(160, Math.ceil(raw.length / 2) + 80)),
      signal,
    });
    return splitThink(res.content).text.trim();
  }
}
