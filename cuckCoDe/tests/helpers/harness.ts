// Shared test helpers: temp dirs, mock llama server, AgentRunner harness.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-ignore - plain JS module without type declarations
import * as mockModule from '../../scripts/mock-llama.mjs';
import { AgentRunner, type AgentRunnerOptions } from '../../src/main/agent/agent-runner';
import { ChatStore } from '../../src/main/services/chat-store';
import { GitService } from '../../src/main/services/git-service';
import { DEFAULT_SETTINGS } from '../../src/main/services/settings-store';
import { VaultService } from '../../src/main/vault/vault-service';
import type { AgentEvent, AssistantMessage, Settings, ToolMessage, UiMessage, VaultEvent } from '../../src/shared/types';

export interface MockLlama {
  url: string;
  close(): Promise<void>;
  requests: Array<{
    messages: Array<{ role: string; content?: string | null; tool_calls?: unknown }>;
    tools?: Array<{ function: { name: string } }>;
    tool_choice?: string;
    stream?: boolean;
    temperature?: number;
    top_p?: number;
    top_k?: number;
    min_p?: number;
    presence_penalty?: number;
    max_tokens?: number;
    model?: string;
    chat_template_kwargs?: { enable_thinking?: boolean };
  }>;
}

export const startMockLlama = mockModule.startMockLlama as (opts?: { port?: number }) => Promise<MockLlama>;

export const GIT_TEST_CONFIG = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false'];

export function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function waitFor(pred: () => boolean, timeoutMs = 10_000, intervalMs = 10): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_TEST_CONFIG, ...args], { cwd, encoding: 'utf8', windowsHide: true });
}

export interface Harness {
  runner: AgentRunner;
  events: AgentEvent[];
  root: string;
  rootRef: { value: string | null };
  sessionsDir: string;
  chatsDir: string;
  chats: ChatStore;
  /** Number of onChatChanged callbacks (auto-saves, chat switches). */
  chatChanges: { count: number };
  settings: Settings;
  gitService: GitService;
  serverUrl: { value: string };
  nCtx: { value: number | null };
  workspaceChanges: { count: number };
  /** Present when createHarness was given a vaultRoot (call `await h.vault.select()` first). */
  vault: VaultService | null;
  vaultEvents: VaultEvent[];
  cleanup(): void;
  messages(): UiMessage[];
  tools(): ToolMessage[];
  assistants(): AssistantMessage[];
  read(rel: string): string;
  exists(rel: string): boolean;
}

export interface HarnessOptions {
  /** Attaches a VaultService (no fs.watch) over this vault folder, sharing the harness settings. */
  vaultRoot?: string;
  /** Optional override for run_command idle/no-output watchdog in ms (deterministic tests). */
  commandIdleTimeoutMs?: number;
  /** Extra AgentRunner options (e.g. ensureServerOnline, goalBackoffMs for the night-shift tests). */
  runnerOptions?: Partial<AgentRunnerOptions>;
}

export function createHarness(mock: MockLlama, overrides: Partial<Settings> = {}, extra: HarnessOptions = {}): Harness {
  const base = makeTempDir('cuck-agent');
  const root = path.join(base, 'ws');
  const sessionsDir = path.join(base, 'sessions');
  const chatsDir = path.join(base, 'chats');
  const chats = new ChatStore(chatsDir);
  const chatChanges = { count: 0 };
  fs.mkdirSync(root, { recursive: true });
  const settings: Settings = { ...DEFAULT_SETTINGS, autoGoal: false, ...overrides };
  const events: AgentEvent[] = [];
  const serverUrl = { value: mock.url };
  const nCtx: { value: number | null } = { value: 16384 };
  const workspaceChanges = { count: 0 };
  const rootRef: { value: string | null } = { value: root };
  const gitService = new GitService({ getRoot: () => rootRef.value, setRoot: () => undefined }, { configArgs: GIT_TEST_CONFIG });
  const vaultEvents: VaultEvent[] = [];
  if (extra.vaultRoot) settings.vaultPath = extra.vaultRoot;
  const vault = extra.vaultRoot
    ? new VaultService({
        getSettings: () => settings,
        getWorkspace: () => ({ root: rootRef.value, mainWorktree: null }),
        updateSettings: (patch) => Object.assign(settings, patch),
        emit: (e) => vaultEvents.push(e),
        watch: false,
      })
    : null;
  const runner = new AgentRunner({
    vault: vault ?? undefined,
    getRoot: () => rootRef.value,
    getSettings: () => settings,
    emit: (e) => events.push(e),
    onWorkspaceChanged: () => {
      workspaceChanges.count++;
    },
    serverUrl: () => serverUrl.value,
    getNCtx: () => nCtx.value,
    sessionsDir,
    chats,
    onChatChanged: () => {
      chatChanges.count++;
    },
    git: gitService,
    getModelAlias: () => 'qwen4-mock',
    commandIdleTimeoutMs: extra.commandIdleTimeoutMs,
    ...extra.runnerOptions,
  });
  const messages = () => runner.getMessages();
  return {
    runner,
    events,
    root,
    rootRef,
    sessionsDir,
    chatsDir,
    chats,
    chatChanges,
    settings,
    gitService,
    serverUrl,
    nCtx,
    workspaceChanges,
    vault,
    vaultEvents,
    cleanup: () => {
      vault?.dispose();
      removeDir(base);
    },
    messages,
    tools: () => messages().filter((m): m is ToolMessage => m.kind === 'tool'),
    assistants: () => messages().filter((m): m is AssistantMessage => m.kind === 'assistant'),
    read: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
    exists: (rel) => fs.existsSync(path.join(root, rel)),
  };
}
