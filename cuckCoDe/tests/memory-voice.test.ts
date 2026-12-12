import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatFile } from '../src/main/services/chat-store';
import { ChatStore } from '../src/main/services/chat-store';
import { MemoryService } from '../src/main/services/memory-service';
import { MemoryVaultSync } from '../src/main/services/memory-vault-sync';
import { cleanWhisperOutput, VoiceService } from '../src/main/services/voice-service';

const temps: string[] = [];
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeSilentWavBase64(samples = 1600): string {
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf.toString('base64');
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('MemoryService (JSON source of truth + Obsidian Vault mirror)', () => {
  it('stores facts (with deduplication), indexes projects and chats from ChatStore, searches across all projects and writes the linked _cuckCoDe notes', async () => {
    const dir = tmpDir('cuck-mem-');
    const vaultRoot = tmpDir('cuck-vault-');
    const projA = tmpDir('cuck-proja-');
    const projB = tmpDir('cuck-projb-');
    fs.writeFileSync(path.join(projA, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0', typescript: '^5.0.0' } }));

    const chatsDir = path.join(dir, 'chats');
    const chatStore = new ChatStore(chatsDir);
    const chat1: ChatFile = {
      version: 1,
      id: 'chat-alpha-01',
      projectRoot: projA,
      title: 'Fix autenticazione JWT',
      titleCustom: false,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
      messages: [],
      ui: [
        { id: 'u1', kind: 'user', ts: 1, text: 'Sistema il refresh token JWT in auth.ts', mode: 'code' },
        { id: 't1', kind: 'tool', ts: 2, tool: 'edit_file', title: 'edit_file src/auth.ts', args: {}, status: 'done', output: 'ok', durationMs: 12, mutating: true, filePath: 'src/auth.ts' },
        { id: 'a1', kind: 'assistant', ts: 3, text: 'Corretto il refresh token in src/auth.ts e verificato con i test.', reasoning: '', streaming: false, thinking: true, tokPerSec: 40 },
      ],
      todos: [],
      lastPlan: null,
      planReady: false,
      goal: null,
      compactions: 0,
    };
    const chat2: ChatFile = {
      ...chat1,
      id: 'chat-beta-02',
      projectRoot: projB,
      title: 'Script backup PowerShell',
      ui: [
        { id: 'u2', kind: 'user', ts: 4, text: 'Crea backup.ps1 per salvare i log', mode: 'code' },
        { id: 'a2', kind: 'assistant', ts: 5, text: 'Creato backup.ps1 e testato.', reasoning: '', streaming: false, thinking: true, tokPerSec: 40 },
      ],
    };
    await chatStore.save(chat1);
    await chatStore.save(chat2);

    const mem = new MemoryService({
      filePath: path.join(dir, 'memory.json'),
      chatsDir,
      getKnownProjects: () => [projA, projB],
    });
    const sync = new MemoryVaultSync(mem, () => ({ root: vaultRoot, writable: true, index: null }));
    const snap = await mem.syncFromDisk();
    expect(snap.projects).toHaveLength(2);
    expect(snap.chats).toHaveLength(2);
    await sync.flush();
    expect(mem.getSnapshot().vaultMirrorPath).toBe('_cuckCoDe/00 - cuckCoDe.md');

    const f1 = await mem.addFact({ category: 'preference', text: 'Rispondi sempre in italiano conciso', scope: 'global' });
    const f1Dup = await mem.addFact({ category: 'preference', text: 'rispondi sempre in italiano conciso', scope: 'global' });
    expect(f1Dup.id).toBe(f1.id);
    await mem.addFact({ category: 'decision', text: 'Usa refresh token con rotazione', scope: 'project', projectRoot: projA });

    // Cross-project search finds facts, projects and chats
    const hitsJwt = mem.search('refresh token JWT', projA);
    expect(hitsJwt.some((h) => h.kind === 'fact')).toBe(true);
    expect(hitsJwt.some((h) => h.kind === 'chat' && h.chatId === 'chat-alpha-01')).toBe(true);

    const hitsPs = mem.search('backup PowerShell', projA);
    expect(hitsPs.some((h) => h.kind === 'chat' && h.chatId === 'chat-beta-02')).toBe(true);

    // Prompt block includes global facts, active project facts, recent chats and other projects
    const block = mem.buildPromptBlock(projA, 'current-new-chat');
    expect(block).toContain('<agent_memory>');
    expect(block).toContain('Rispondi sempre in italiano conciso');
    expect(block).toContain('Usa refresh token con rotazione');
    expect(block).toContain('Fix autenticazione JWT');

    // The linked notes are written under _cuckCoDe/ (no Memory.md any more) and JSON reloads cleanly
    await sync.flush();
    const read = (rel: string) => fs.readFileSync(path.join(vaultRoot, ...rel.split('/')), 'utf8');
    expect(fs.existsSync(path.join(vaultRoot, '_cuckCoDe', 'Memory.md'))).toBe(false);
    expect(read('_cuckCoDe/Preferenze.md')).toContain('Rispondi sempre in italiano conciso');
    const hubA = read(`_cuckCoDe/Projects/${path.basename(projA)}.md`);
    expect(hubA).toContain('Usa refresh token con rotazione');
    expect(hubA).toContain('Fix autenticazione JWT');
    expect(read(`_cuckCoDe/Projects/${path.basename(projB)}.md`)).toContain('Script backup PowerShell');
    expect(read('_cuckCoDe/00 - cuckCoDe.md')).toContain(`[[_cuckCoDe/Projects/${path.basename(projA)}|${path.basename(projA)}]]`);

    const reloaded = new MemoryService({ filePath: path.join(dir, 'memory.json') });
    expect(reloaded.getSnapshot().facts).toHaveLength(2);
    expect(reloaded.getSnapshot().chats).toHaveLength(2);

    await mem.deleteFact(f1.id);
    expect(mem.getSnapshot().facts).toHaveLength(1);
  });
});

describe('VoiceService (offline Whisper + Qwen4 correction)', () => {
  it('cleans Whisper artifacts and normalizes technical casing', () => {
    expect(cleanWhisperOutput('[00:00:00.000 --> 00:00:02.000] [Musica]\n')).toBe('');
    expect(cleanWhisperOutput('controlla il file typescript e il json con powershell')).toBe(
      'Controlla il file TypeScript e il JSON con PowerShell',
    );
  });

  it('transcribes WAV via whisper runner and applies AI correction when server is online and idle', async () => {
    const qwenRoot = tmpDir('cuck-qwen-');
    const wdir = path.join(qwenRoot, 'whisper');
    fs.mkdirSync(wdir, { recursive: true });
    fs.writeFileSync(path.join(wdir, 'whisper-cli.exe'), 'stub');
    fs.writeFileSync(path.join(wdir, 'ggml-small-q5_1.bin'), 'stub');

    let seenArgs: string[] = [];
    const voice = new VoiceService({
      getQwenRoot: () => qwenRoot,
      getServerUrl: () => 'http://127.0.0.1:8080',
      isServerOnline: () => true,
      isAgentBusy: () => false,
      getContextHints: async () => ['cuckCoDe', 'agent-runner.ts'],
      whisperRunner: async (_exe, args) => {
        seenArgs = args;
        return 'allora cioè controlla agent runner punto ts';
      },
      corrector: async () => 'Controlla agent-runner.ts.',
    });

    expect(voice.getStatus()).toMatchObject({ available: true, modelName: 'ggml-small-q5_1.bin' });
    const res = await voice.transcribe(makeSilentWavBase64(), { lang: 'it', correct: true });
    expect(seenArgs).toContain('-l');
    expect(seenArgs).toContain('it');
    expect(res.rawText).toBe('Allora cioè controlla agent runner punto ts');
    expect(res.text).toBe('Controlla agent-runner.ts.');
    expect(res.corrected).toBe(true);
  });

  it('falls back gracefully to deterministic cleaned text when agent is busy or corrector fails', async () => {
    const qwenRoot = tmpDir('cuck-qwen-');
    const wdir = path.join(qwenRoot, 'whisper');
    fs.mkdirSync(wdir, { recursive: true });
    fs.writeFileSync(path.join(wdir, 'whisper-cli.exe'), 'stub');
    fs.writeFileSync(path.join(wdir, 'ggml-small-q5_1.bin'), 'stub');

    const voice = new VoiceService({
      getQwenRoot: () => qwenRoot,
      getServerUrl: () => 'http://127.0.0.1:8080',
      isServerOnline: () => true,
      isAgentBusy: () => true, // slot -np 1 occupied: must NOT call LLM corrector
      whisperRunner: async () => 'aggiungi test per typescript',
      corrector: async () => {
        throw new Error('should not be called');
      },
    });
    const res = await voice.transcribe(makeSilentWavBase64());
    expect(res.text).toBe('Aggiungi test per TypeScript');
    expect(res.corrected).toBe(false);
  });

  it('rejects non-WAV payloads cleanly', async () => {
    const qwenRoot = tmpDir('cuck-qwen-');
    const wdir = path.join(qwenRoot, 'whisper');
    fs.mkdirSync(wdir, { recursive: true });
    fs.writeFileSync(path.join(wdir, 'whisper-cli.exe'), 'stub');
    fs.writeFileSync(path.join(wdir, 'ggml-small-q5_1.bin'), 'stub');

    const voice = new VoiceService({
      getQwenRoot: () => qwenRoot,
      getServerUrl: () => 'http://127.0.0.1:8080',
      isServerOnline: () => false,
      isAgentBusy: () => false,
    });
    await expect(voice.transcribe(Buffer.from('not a wav file payload at all 12345678901234567890').toString('base64'))).rejects.toThrow(/PCM WAV/);
  });
});
