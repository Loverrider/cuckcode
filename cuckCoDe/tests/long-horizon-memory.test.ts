import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner } from '../src/main/agent/agent-runner';
import { extractExplicitUserRules, SessionWorkingMemory } from '../src/main/agent/working-memory';
import { ChatStore, type ChatFile } from '../src/main/services/chat-store';
import { GitService } from '../src/main/services/git-service';
import { MemoryService, summarizeChatFile } from '../src/main/services/memory-service';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const temps: string[] = [];
const mocks: ScriptedMock[] = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(async () => {
  while (mocks.length) await mocks.pop()!.close();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('WorkingMemory & deterministic user rule extraction', () => {
  it('extracts explicit rules, prohibitions, toolchain commands and dead-ends while ignoring normal questions', () => {
    const rules = extractExplicitUserRules(
      [
        'Ricorda che il linker EFI richiede /ENTRY:EfiMain senza CRT.',
        'Non usare mai allocazioni heap dopo ExitBootServices.',
        'Il comando di build è build.cmd --arch x64.',
        'Abbiamo già provato -O3 con clang ma crasha al boot.',
        'Puoi controllare perché BootServices fallisce?',
      ].join('\n'),
    );
    expect(rules.length).toBeGreaterThanOrEqual(3);
    expect(rules.some((r) => /ENTRY:EfiMain/i.test(r.text))).toBe(true);
    expect(rules.some((r) => /ExitBootServices/i.test(r.text) && r.category === 'convention')).toBe(true);
    expect(rules.some((r) => /build\.cmd/i.test(r.text) && r.category === 'architecture')).toBe(true);
    expect(extractExplicitUserRules('Come funziona GOP in UEFI?')).toHaveLength(0);
    expect(extractExplicitUserRules('/goal sistema il bootloader')).toHaveLength(0);
  });

  it('tracks edits, deduplicates failures, clears resolved failures, hydrates from UI and exposes them to the compaction state block', () => {
    const wm = new SessionWorkingMemory();
    wm.recordEdit('src/efi_main.c', 12, 3);
    wm.recordCommandFailure('node build-efi.js', 'error LNK2019: unresolved external symbol _fltused');
    wm.recordCommandFailure('node build-efi.js', 'error LNK2019: unresolved external symbol _fltused');
    wm.recordConstraint('Usa sempre /NODEFAULTLIB');

    const block1 = wm.renderPromptBlock();
    expect(block1).toContain('<session_working_memory>');
    expect(block1).toContain('src/efi_main.c (+12/-3)');
    expect(block1).toContain('(2x)');
    expect(block1).toContain('Usa sempre /NODEFAULTLIB');

    expect(wm.getEditedFiles()).toEqual([{ file: 'src/efi_main.c', added: 12, deleted: 3 }]);
    const failed = wm.getFailedAttempts();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ command: 'node build-efi.js', count: 2 });
    expect(failed[0].error).toMatch(/lnk2019/i);

    wm.recordCommandSuccess('node build-efi.js');
    const block2 = wm.renderPromptBlock();
    expect(block2).toContain('Ultima verifica: PASS');
    expect(block2).not.toContain('Tentativi/errori già falliti');

    // Hydrate from persisted UI
    const wm2 = new SessionWorkingMemory();
    wm2.hydrateFromUi([
      { id: 'u1', kind: 'user', ts: 1, text: 'Non usare mai printf dentro il driver EFI.', mode: 'code' },
      { id: 't1', kind: 'tool', ts: 2, tool: 'edit_file', title: 'edit_file src/gop.c', args: {}, status: 'done', output: 'ok', durationMs: 5, mutating: true, filePath: 'src/gop.c', diff: { added: 4, deleted: 1, hunks: [], truncated: false } },
      { id: 't2', kind: 'tool', ts: 3, tool: 'run_command', title: 'run_command clang efi.c', args: { command: 'clang efi.c' }, status: 'error', output: 'fatal error: Uefi.h: No such file or directory', durationMs: 10, mutating: true, filePath: null },
    ]);
    const hydrated = wm2.renderPromptBlock();
    expect(hydrated).toContain('src/gop.c (+4/-1)');
    expect(hydrated).toContain('clang efi.c');
    expect(hydrated).toContain('Non usare mai printf');
  });
});

describe('MemoryService long-horizon features', () => {
  it('deduplicates semantically similar facts, indexes failed attempts, recalls beyond top-12 and reads past chats safely', async () => {
    const dir = tmpDir('cuck-lhm-');
    const proj = tmpDir('cuck-efi-');
    const chatsDir = path.join(dir, 'chats');
    const chatStore = new ChatStore(chatsDir);

    const oldChat: ChatFile = {
      version: 1,
      id: 'chat-efi-debug-01',
      projectRoot: proj,
      title: 'Debug ExitBootServices e GOP',
      titleCustom: false,
      createdAt: Date.now() - 86_400_000,
      updatedAt: Date.now() - 80_000_000,
      messages: [],
      ui: [
        { id: 'u1', kind: 'user', ts: 1, text: 'ExitBootServices ritorna EFI_INVALID_PARAMETER su OVMF', mode: 'code' },
        { id: 't1', kind: 'tool', ts: 2, tool: 'run_command', title: 'run_command build-efi.cmd', args: { command: 'build-efi.cmd' }, status: 'error', output: 'error: EFI_INVALID_PARAMETER calling ExitBootServices with stale MapKey', durationMs: 20, mutating: true, filePath: null },
        { id: 't2', kind: 'tool', ts: 3, tool: 'edit_file', title: 'edit_file src/boot.c', args: {}, status: 'done', output: 'ok', durationMs: 5, mutating: true, filePath: 'src/boot.c' },
        { id: 't3', kind: 'tool', ts: 4, tool: 'run_command', title: 'run_command build-efi.cmd', args: { command: 'build-efi.cmd' }, status: 'done', output: 'OK', durationMs: 20, mutating: true, filePath: null },
        { id: 'a1', kind: 'assistant', ts: 5, text: 'Risolto: GetMemoryMap va richiamato subito prima di ExitBootServices senza allocazioni intermedie.', reasoning: '', streaming: false, thinking: true, tokPerSec: 40 },
      ],
      todos: [{ id: '1', title: 'Fix MapKey staleness', status: 'done' }],
      lastPlan: null,
      planReady: false,
      goal: null,
      compactions: 0,
    };
    await chatStore.save(oldChat);

    const summary = summarizeChatFile(oldChat);
    expect(summary.filesModified).toContain('src/boot.c');
    expect(summary.failedAttempts?.[0]).toContain('build-efi.cmd');
    expect(summary.verifiedCommands).toContain('build-efi.cmd');
    expect(summary.completedTodos).toContain('Fix MapKey staleness');

    // The files these facts refer to exist in the project (a fact whose files are all gone is treated as stale and never recalled).
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    for (const f of ['src/efi_main.c', 'src/crt_stubs.c', 'build.cmd']) fs.writeFileSync(path.join(proj, f), '/* stub */\n');

    const mem = new MemoryService({ filePath: path.join(dir, 'memory.json'), chatsDir, getKnownProjects: () => [proj] });
    await mem.syncFromDisk();

    // Semantic deduplication updates an existing similar fact instead of creating duplicates
    const a = await mem.addFact({
      category: 'architecture',
      text: 'Il target UEFI x64 usa subsystem EFI_APPLICATION senza libreria standard CRT',
      scope: 'project',
      projectRoot: proj,
      files: ['src/efi_main.c'],
    });
    const b = await mem.addFact({
      category: 'architecture',
      text: 'Il target UEFI x64 usa subsystem EFI_APPLICATION senza libreria standard CRT e con /ENTRY:EfiMain',
      scope: 'project',
      projectRoot: proj,
      files: ['build.cmd'],
    });
    expect(b.id).toBe(a.id);
    expect(b.files).toEqual(expect.arrayContaining(['src/efi_main.c', 'build.cmd']));

    // Record 14 additional facts so a specific older fix falls outside the base top-12 prompt slice
    const deepFix = await mem.recordVerifiedFix({
      errorKey: 'deadbeef1234',
      errorSignature: 'error lnk2019: unresolved external symbol _fltused in <path>',
      rootCause: 'simbolo _fltused mancante con /NODEFAULTLIB',
      verifiedFix: 'definito int _fltused = 0 in src/crt_stubs.c',
      command: 'build-efi.cmd',
      files: ['src/crt_stubs.c'],
      projectRoot: proj,
      sourceChatId: 'chat-efi-debug-01',
    });
    const fillerTopics = [
      'Usa tabulazione a due spazi nei sorgenti C',
      'Mantieni le intestazioni header con include guard espliciti',
      'Compila le immagini ISO con xorriso senza compressione',
      'Salva gli artefatti di debug nella cartella out-symbols',
      'Esegui QEMU con firmware OVMF x64 in modalita seriale',
      'Attiva i log UART su porta COM1 per il bootloader',
      'Verifica la tabella ACPI RSDT prima del salto al kernel',
      'Mantieni la mappa di memoria allineata a pagine 4KiB',
      'Disabilita watchdog timer UEFI dopo il caricamento',
      'Firma i moduli binari con certificato locale di test',
      'Usa struttura packed per i descrittori PCI Express',
      'Evita eccezioni C++ nei driver di avvio bare metal',
      'Registra i codici di stato su buffer circolare statico',
      'Confronta gli hash SHA256 dopo ogni generazione binario',
    ];
    for (const topic of fillerTopics) {
      await mem.addFact({
        category: 'preference',
        text: topic,
        scope: 'project',
        projectRoot: proj,
        pinned: true,
        source: 'user', // pinned preferences are the user's own: they rank above a verified fix in the base prompt
      });
    }

    // Lookup error output matches persisted fix directly without any Vault
    const errHit = mem.lookupErrorOutput('boot.obj : error LNK2019: unresolved external symbol _fltused in src/efi_main.c', proj);
    expect(errHit).not.toBeNull();
    expect(errHit!.fact.id).toBe(deepFix.id);
    expect(errHit!.text).toContain('[Memoria errori persistente');
    expect(errHit!.text).toContain('_fltused');

    // Contextual turn recall pulls the older fix when touching src/crt_stubs.c or mentioning _fltused
    const recall = mem.buildTurnRecall('Ho di nuovo errore _fltused nel linker', proj, 'chat-current-99', ['src/crt_stubs.c']);
    expect(recall).toContain('<memory_recall>');
    expect(recall).toContain('_fltused');

    // readChatTranscript returns exact past turns and supports query filtering
    const transcript = await mem.readChatTranscript('chat-efi-debug-01', { query: 'MapKey' });
    expect(transcript).toContain('Debug ExitBootServices e GOP');
    expect(transcript).toContain('GetMemoryMap');
    expect(transcript).toContain('src/boot.c');

    // Path traversal on chat_id is rejected
    await expect(mem.readChatTranscript('../secret')).rejects.toThrow(/chat_id non valido/);
  });
});

describe('AgentRunner end-to-end long-horizon learning across chats (no Vault required)', () => {
  it('auto-learns user rule + FAIL->edit->PASS fix in Chat 1, then recalls fix and reads Chat 1 in Chat 2 while keeping KV cache stable', async () => {
    const appDir = tmpDir('cuck-agent-app-');
    const ws = tmpDir('cuck-agent-ws-');
    fs.writeFileSync(path.join(ws, 'check.js'), 'console.error("error LNK2019: unresolved external symbol _fltused"); process.exit(1);\n', 'utf8');

    const chatsDir = path.join(appDir, 'chats');
    const chatStore = new ChatStore(chatsDir);
    const memory = new MemoryService({ filePath: path.join(appDir, 'memory.json'), chatsDir, getKnownProjects: () => [ws] });

    let phase: 'chat1' | 'chat2' = 'chat1';
    let chat1Id = '';
    const mock = await startScriptedMock((req, callIndex) => {
      if (phase === 'chat1') {
        if (callIndex === 0) return { toolCalls: [{ name: 'run_command', args: { command: 'node check.js' } }] };
        if (callIndex === 1) {
          return {
            toolCalls: [
              { name: 'write_file', args: { path: 'check.js', content: 'console.log("EFI_OK");\n' } },
              { name: 'run_command', args: { command: 'node check.js' } },
            ],
          };
        }
        return { text: 'Corretto check.js e verificato con EFI_OK.' };
      }
      // Chat 2
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'user' && last.content?.includes('leggi la vecchia chat')) {
        return { toolCalls: [{ name: 'memory_read_chat', args: { chat_id: chat1Id, query: 'LNK2019' } }] };
      }
      if (last?.role === 'tool' && last.content?.includes('LNK2019')) {
        return { text: 'Ho letto la chat precedente: il problema era LNK2019 su check.js.' };
      }
      if (last?.role === 'user' && last.content?.includes('riproviamo il build')) {
        return { toolCalls: [{ name: 'run_command', args: { command: 'node check.js' } }] };
      }
      if (last?.role === 'tool') {
        return { text: 'Visto il suggerimento dalla memoria errori persistente!' };
      }
      return { text: 'Ok.' };
    });
    mocks.push(mock);

    const git = new GitService({ getRoot: () => ws, setRoot: () => undefined });
    const runner = new AgentRunner({
      getRoot: () => ws,
      getProjectRoot: () => ws,
      chats: chatStore,
      memory,
      getSettings: () => ({ ...DEFAULT_SETTINGS, autoGoal: false, serverUrl: mock.url, vaultEnabled: false, vaultPath: '' }),
      emit: () => undefined,
      onWorkspaceChanged: () => undefined,
      serverUrl: () => mock.url,
      getNCtx: () => 65536,
      sessionsDir: path.join(appDir, 'sessions'),
      git,
    });

    // Chat 1: user states a durable rule and agent fixes a failing command
    await runner.newChat(ws);
    chat1Id = runner.getActiveChat()!.chatId;
    await runner.submit('Ricorda che il comando di build è node check.js. Sistema check.js.');
    await memory.flush();

    const snap = memory.getSnapshot();
    expect(snap.facts.some((f) => f.category === 'fix' && /LNK2019|_fltused/i.test(f.text))).toBe(true);
    expect(snap.facts.some((f) => /node check\.js/i.test(f.text))).toBe(true);
    expect(snap.chats.some((c) => c.chatId === chat1Id)).toBe(true);
    // trust labels: the verified fix is 'verified', the rule the user typed is 'user'
    expect(snap.facts.find((f) => f.category === 'fix' && /LNK2019|_fltused/i.test(f.text))?.source).toBe('verified');
    expect(snap.facts.find((f) => f.category !== 'fix' && /node check\.js/i.test(f.text))?.source).toBe('user');

    // Chat 2: new chat in the same project
    phase = 'chat2';
    fs.writeFileSync(path.join(ws, 'check.js'), 'console.error("error LNK2019: unresolved external symbol _fltused"); process.exit(1);\n', 'utf8');
    await runner.newChat(ws);
    const reqStart = mock.requests.length;

    // Turn 1 in Chat 2: agent reads Chat 1 via memory_read_chat
    await runner.submit('Per favore leggi la vecchia chat sul linker.');
    const chat2FirstReq = mock.requests[reqStart];
    expect(chat2FirstReq.messages[0].content).toContain(chat1Id);
    expect(chat2FirstReq.messages[0].content).toContain('node check.js');
    const readToolMsg = mock.requests[reqStart + 1].messages.find((m) => m.role === 'tool');
    expect(readToolMsg?.content).toContain('LNK2019');

    // Turn 2 in Chat 2: same error recurs -> persistent error memory is prepended automatically, AND messages[0] stays identical (KV cache preserved)
    const reqBeforeTurn2 = mock.requests.length;
    await runner.submit('Ok riproviamo il build adesso.');
    const turn2FirstReq = mock.requests[reqBeforeTurn2];
    expect(turn2FirstReq.messages[0].content).toBe(chat2FirstReq.messages[0].content);
    const turn2ToolMsgs = mock.requests[reqBeforeTurn2 + 1].messages.filter((m) => m.role === 'tool');
    const failToolMsg = turn2ToolMsgs[turn2ToolMsgs.length - 1];
    expect(failToolMsg?.content).toContain('[Memoria errori persistente');
  });
});
