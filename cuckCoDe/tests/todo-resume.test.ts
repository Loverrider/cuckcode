import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner } from '../src/main/agent/agent-runner';
import {
  applyTodoUpdate,
  buildResumeContext,
  formatTodoUpdateMessage,
  isContinueMessage,
  normalizeTodoStatus,
  todoStats,
} from '../src/main/agent/todo-state';
import { ChatStore } from '../src/main/services/chat-store';
import { GitService } from '../src/main/services/git-service';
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

describe('todo-state (robust checklist & "continua" resume logic)', () => {
  it('normalizes Italian, English, checkbox symbols and boolean todo statuses', () => {
    expect(normalizeTodoStatus('fatto')).toBe('done');
    expect(normalizeTodoStatus('completata')).toBe('done');
    expect(normalizeTodoStatus('[x]')).toBe('done');
    expect(normalizeTodoStatus('✓')).toBe('done');
    expect(normalizeTodoStatus(undefined, { done: true })).toBe('done');
    expect(normalizeTodoStatus('in corso')).toBe('in_progress');
    expect(normalizeTodoStatus('[~]')).toBe('in_progress');
    expect(normalizeTodoStatus('wip')).toBe('in_progress');
    expect(normalizeTodoStatus('da fare')).toBe('pending');
  });

  it('auto-merges partial updates without wiping remaining tasks, prevents accidental empty wipes, and enforces a single in_progress item', () => {
    const init = applyTodoUpdate([], [
      { title: 'Explore bootmgr_hook.c', status: 'in_progress' },
      { title: 'TASK 1: Fix 26H2 pattern', status: 'in_progress' },
      { title: 'TASK 2: Splash screen', status: 'pending' },
      { title: 'TASK 3: Final build + verify', status: 'pending' },
    ]);
    // Only the first in_progress stays in_progress
    expect(init.todos).toHaveLength(4);
    expect(init.todos[0].status).toBe('in_progress');
    expect(init.todos[1].status).toBe('pending');

    // Accidental empty array preserves checklist unless clear: true
    const emptyAttempt = applyTodoUpdate(init.todos, []);
    expect(emptyAttempt.preservedFromEmpty).toBe(true);
    expect(emptyAttempt.todos).toHaveLength(4);

    // Partial update (1–2 matching items) auto-merges instead of wiping the other tasks
    const partial = applyTodoUpdate(init.todos, [
      { title: 'Explore bootmgr_hook.c', status: 'fatto' },
      { title: 'Fix 26H2 pattern', status: 'in corso' },
    ]);
    expect(partial.appliedMode).toBe('merge');
    expect(partial.todos).toHaveLength(4);
    expect(partial.todos[0].status).toBe('done');
    expect(partial.todos[1].status).toBe('in_progress');
    expect(partial.todos[2].status).toBe('pending');
    expect(formatTodoUpdateMessage(partial)).toContain('1/4 completate (25%)');

    // Explicit clear: true clears the list
    const cleared = applyTodoUpdate(partial.todos, [], { clear: true });
    expect(cleared.todos).toHaveLength(0);
  });

  it('detects short Italian/English continue nudges and builds actionable resume context (including 0/N warning)', () => {
    expect(isContinueMessage('continua')).toBe(true);
    expect(isContinueMessage('ok, vai avanti!')).toBe(true);
    expect(isContinueMessage('Prosegui col task')).toBe(true);
    expect(isContinueMessage('resume')).toBe(true);
    expect(isContinueMessage('continua a spiegarmi come funziona il protocollo GOP in UEFI nel dettaglio')).toBe(false);
    expect(isContinueMessage('/goal continua')).toBe(false);

    const todos = applyTodoUpdate([], [
      { title: 'Explore bootmgr_hook.c', status: 'in_progress' },
      { title: 'Fix 26H2 pattern', status: 'pending' },
      { title: 'Build EFI', status: 'pending' },
    ]).todos;
    const ctx = buildResumeContext({ todos, hasEditedFiles: true, wasInterrupted: true });
    expect(ctx).toContain('<resume_context>');
    expect(ctx).toContain('0/3');
    expect(ctx).toContain('file già modificati');
    expect(ctx).toContain('Explore bootmgr_hook.c');
  });
});

describe('AgentRunner checklist auto-nudges, sync gate and "continua" resume', () => {
  it('nudges stale checklist after edits, preserves all items on partial merge, fires sync gate, and injects <resume_context> on "continua"', async () => {
    const appDir = tmpDir('cuck-todo-app-');
    const ws = tmpDir('cuck-todo-ws-');
    fs.writeFileSync(path.join(ws, 'a.js'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'b.js'), 'export const b = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'c.js'), 'export const c = 1;\n', 'utf8');

    const chatsDir = path.join(appDir, 'chats');
    const chatStore = new ChatStore(chatsDir);
    let sawStaleNudge = false;
    let sawSyncGate = false;
    let sawResumeContext = false;

    const mock = await startScriptedMock((req, callIndex) => {
      const last = req.messages[req.messages.length - 1];
      if (req.messages.some((m) => m.role === 'tool' && m.content?.includes('[PROMEMORIA CHECKLIST'))) {
        sawStaleNudge = true;
      }
      if (last?.role === 'user' && last.content?.includes('[ALLINEA CHECKLIST PRIMA DI CHIUDERE')) {
        sawSyncGate = true;
        return {
          toolCalls: [
            {
              name: 'update_todo',
              args: {
                items: [
                  { title: 'Aggiorna moduli a/b/c', status: 'fatto' },
                  { title: 'Verifica finale', status: 'in_progress' },
                ],
              },
            },
          ],
        };
      }
      if (last?.role === 'user' && last.content?.includes('<resume_context>')) {
        sawResumeContext = true;
        return {
          toolCalls: [
            {
              name: 'update_todo',
              args: {
                mode: 'merge',
                items: [{ title: 'Verifica finale', status: 'done' }],
              },
            },
          ],
        };
      }
      if (callIndex === 0) {
        return {
          toolCalls: [
            {
              name: 'update_todo',
              args: {
                items: [
                  { title: 'Aggiorna moduli a/b/c', status: 'in_progress' },
                  { title: 'Verifica finale', status: 'pending' },
                  { title: 'Documentazione', status: 'pending' },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 1) {
        return {
          toolCalls: [
            { name: 'write_file', args: { path: 'a.js', content: 'export const a = 2;\n' } },
            { name: 'write_file', args: { path: 'b.js', content: 'export const b = 2;\n' } },
            { name: 'write_file', args: { path: 'c.js', content: 'export const c = 2;\n' } },
            { name: 'run_command', args: { command: 'node -e "console.log(1)"' } },
          ],
        };
      }
      if (callIndex === 2) {
        // Attempt to finish without updating checklist (should NOT trigger sync gate on turn 1 because update_todo ran in callIndex 0)
        return { text: 'Prima parte completata.' };
      }
      if (last?.role === 'user' && last.content?.includes('fai una seconda modifica')) {
        return {
          toolCalls: [
            { name: 'write_file', args: { path: 'a.js', content: 'export const a = 3;\n' } },
            { name: 'run_command', args: { command: 'node -e "console.log(2)"' } },
          ],
        };
      }
      if (last?.role === 'tool' && last.content?.includes('Checklist aggiornata')) {
        return { text: 'Checklist aggiornata.' };
      }
      return { text: 'Fatto.' };
    });
    mocks.push(mock);

    const git = new GitService({ getRoot: () => ws, setRoot: () => undefined });
    const runner = new AgentRunner({
      getRoot: () => ws,
      getProjectRoot: () => ws,
      chats: chatStore,
      getSettings: () => ({ ...DEFAULT_SETTINGS, autoGoal: false, serverUrl: mock.url, vaultEnabled: false, vaultPath: '' }),
      emit: () => undefined,
      onWorkspaceChanged: () => undefined,
      serverUrl: () => mock.url,
      getNCtx: () => 65536,
      sessionsDir: path.join(appDir, 'sessions'),
      git,
    });

    await runner.newChat(ws);
    // Turn 1: creates 3 todos then does 3 edits -> stale todo nudge fires on 3rd edit
    await runner.submit('Aggiorna a, b, c e prepara la verifica.');
    expect(sawStaleNudge).toBe(true);
    expect(todoStats(runner.getState().todos).total).toBe(3);

    // Turn 2: edits and verifies without calling update_todo -> sync gate fires before closing and auto-merges partial items!
    await runner.submit('fai una seconda modifica su a.js');
    expect(sawSyncGate).toBe(true);
    const afterTurn2 = runner.getState().todos;
    expect(afterTurn2).toHaveLength(3); // partial update preserved the 3rd item!
    expect(afterTurn2[0].status).toBe('done');
    expect(afterTurn2[1].status).toBe('in_progress');
    expect(afterTurn2[2].status).toBe('pending');

    // Turn 3: user sends "continua" -> <resume_context> injected cleanly, KV cache prefix preserved
    const reqBeforeContinue = mock.requests.length;
    await runner.submit('continua');
    expect(sawResumeContext).toBe(true);
    expect(mock.requests[reqBeforeContinue].messages[0].content).toBe(mock.requests[0].messages[0].content);
    const afterContinue = runner.getState().todos;
    expect(afterContinue[0].status).toBe('done');
    expect(afterContinue[1].status).toBe('done');
    expect(afterContinue[2].status).toBe('pending');
  });
});
