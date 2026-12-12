// Electron main process: lifecycle, secure BrowserWindow, service wiring.
import { app, BrowserWindow, dialog, nativeTheme, powerSaveBlocker, session, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PUSH } from '../shared/ipc';
import type { AppInfo, ThemeSetting } from '../shared/types';
import { AgentRunner } from './agent/agent-runner';
import { isTrustedRendererUrl, resolveInside } from './agent/security';
import { broadcast, registerIpc } from './ipc';
import { BeastModeService, listProcessesWin } from './services/beast-mode';
import { ChatStore, sameProject } from './services/chat-store';
import { GitService } from './services/git-service';
import { GpuMonitor } from './services/gpu-monitor';
import { MemoryService } from './services/memory-service';
import { MemoryVaultSync } from './services/memory-vault-sync';
import { ProjectsService, projectKeyOf } from './services/projects';
import { ServerManager } from './services/server-manager';
import { SleepGuard } from './services/sleep-guard';
import { detectQwenRoot, SettingsStore } from './services/settings-store';
import { TerminalService } from './services/terminal';
import { VoiceService } from './services/voice-service';
import { WorkspaceService } from './services/workspace';
import { VaultService } from './vault/vault-service';

const SMOKE = process.argv.includes('--smoke-test') || process.env.CUCK_SMOKE_TEST === '1';
const CUSTOM_USER_DATA = process.env.CUCK_USER_DATA?.trim() || '';
const ISOLATED = SMOKE || Boolean(CUSTOM_USER_DATA);
const DEV_URL = process.env.CUCK_DEV_URL || '';
const SMOKE_FILE = path.join(os.tmpdir(), 'cuckcode-smoke.json');
const SMOKE_TIMEOUT_MS = 25_000;

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'";

const OVERLAY = {
  light: { color: '#f5f5f7', symbolColor: '#1d1d1f', background: '#f5f5f7' },
  dark: { color: '#232325', symbolColor: '#f5f5f7', background: '#1c1c1e' },
} as const;

let mainWindow: BrowserWindow | null = null;
let smokeTimer: ReturnType<typeof setTimeout> | null = null;

if (CUSTOM_USER_DATA) {
  // Isolated profile (e.g. E2E): never touch real user settings/chats nor collide with a running instance.
  app.setPath('userData', path.resolve(CUSTOM_USER_DATA));
} else if (SMOKE) {
  // Isolated profile: the smoke test must not touch real settings/sessions nor collide with a running instance.
  app.setPath('userData', path.join(os.tmpdir(), 'cuckcode-smoke-userdata'));
}

function themeKey(): 'light' | 'dark' {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function applyOverlay(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const t = OVERLAY[themeKey()];
  mainWindow.setBackgroundColor(t.background);
  try {
    mainWindow.setTitleBarOverlay({ color: t.color, symbolColor: t.symbolColor, height: 44 });
  } catch {
    /* overlay not supported on this platform */
  }
}

function writeSmoke(payload: Record<string, unknown>): void {
  try {
    fs.writeFileSync(SMOKE_FILE, JSON.stringify(payload), 'utf8');
  } catch {
    /* best effort */
  }
}

function smokeFail(reason: string): void {
  writeSmoke({ ok: false, reason, ts: Date.now() });
  app.exit(1);
}

async function boot(): Promise<void> {
  const userData = app.getPath('userData');
  const settings = new SettingsStore(path.join(userData, 'settings.json'));
  nativeTheme.themeSource = settings.get().theme;

  const getQwenRoot = (): string | null => {
    const s = settings.get();
    return detectQwenRoot({
      settingsRoot: s.qwenRoot,
      portableDir: process.env.PORTABLE_EXECUTABLE_DIR ?? null,
      appPath: app.getAppPath(),
      home: os.homedir(),
      startScript: s.startScript,
    });
  };

  let workspace: WorkspaceService;
  let memorySync: MemoryVaultSync | undefined;
  const git = new GitService({
    getRoot: () => workspace.getRoot(),
    setRoot: (p) => workspace.setActiveRoot(p),
  });
  const vault = new VaultService({
    getSettings: () => settings.get(),
    getWorkspace: () => {
      const info = workspace?.getInfo() ?? null;
      return { root: workspace?.getRoot() ?? null, mainWorktree: info?.mainWorktree ?? null };
    },
    updateSettings: (patch) => void settings.update(patch),
    emit: (e) => {
      broadcast(PUSH.vaultEvent, e);
      if (e.type === 'info') memorySync?.notifyVault();
    },
    onNotesUsed: (paths) => memory.recordVaultNoteUse(projectKeyOf(workspace?.getInfo() ?? null) ?? workspace?.getRoot() ?? null, paths),
    onWriteDirChanged: () => memorySync?.schedule(),
    semantic: {
      qwenRoot: getQwenRoot,
      storeDir: path.join(userData, 'vault-embeddings'),
      isBusy: () => agent.getState().running,
    },
  });
  workspace = new WorkspaceService({
    git,
    settings,
    onChanged: (info) => {
      broadcast(PUSH.workspaceChanged, info);
      void vault.select(); // re-evaluates dedicated/global vault on workspace or worktree switch (re-index only if it changed)
    },
  });

  const server = new ServerManager({
    getSettings: () => settings.get(),
    getQwenRoot,
    onStatus: (st) => broadcast(PUSH.serverStatus, st),
    onLog: (lines) => broadcast(PUSH.serverLog, lines),
  });
  const gpu = new GpuMonitor((stats) => broadcast(PUSH.gpuStats, stats));
  const terminal = new TerminalService({
    getRoot: () => workspace.getRoot(),
    onData: (e) => broadcast(PUSH.terminalData, e),
    onExit: (e) => broadcast(PUSH.terminalExit, e),
    onFinished: () => workspace.notifyChanged(),
  });
  const chats = new ChatStore(path.join(userData, 'chats'));
  const memory = new MemoryService({
    filePath: path.join(userData, 'memory.json'),
    chatsDir: path.join(userData, 'chats'),
    getKnownProjects: () => settings.get().projects,
    onChanged: () => {
      broadcast(PUSH.memoryChanged, null);
      memorySync?.schedule();
    },
    onVaultNotesUsed: () => memorySync?.schedule(),
  });
  memorySync = new MemoryVaultSync(memory, () => ({ root: vault.getRoot(), writable: vault.isWritable(), index: vault.getIndex() }));
  let projects: ProjectsService | null = null;
  // Night shift: Windows must not suspend the PC while an unattended /goal runs (screen may still turn off).
  const sleepGuard = new SleepGuard(powerSaveBlocker);
  const agent = new AgentRunner({
    getRoot: () => workspace.getRoot(),
    getProjectRoot: () => projectKeyOf(workspace.getInfo()) ?? workspace.getRoot(),
    onChatChanged: () => projects?.onChatChanged(),
    chats,
    getSettings: () => settings.get(),
    emit: (e) => {
      broadcast(PUSH.agentEvent, e);
      sleepGuard.onAgentEvent(e);
    },
    onWorkspaceChanged: () => workspace.notifyChanged(),
    serverUrl: () => settings.get().serverUrl,
    getNCtx: () => server.getNCtx(),
    sessionsDir: path.join(userData, 'sessions'),
    git,
    getModelAlias: () => server.getModel(),
    // Night shift: an unattended /goal restarts a dead llama-server instead of stopping for the night.
    ensureServerOnline: (timeoutMs) => server.ensureOnline({ timeoutMs, allowRestart: true }),
    vault,
    memory,
  });

  const voice = new VoiceService({
    getQwenRoot,
    getServerUrl: () => settings.get().serverUrl,
    getModelAlias: () => server.getModel(),
    isServerOnline: () => server.getStatus().state === 'online',
    isAgentBusy: () => agent.getState().running,
    getContextHints: async () => {
      const info = workspace.getInfo();
      const hints: string[] = [];
      if (info?.name) hints.push(info.name);
      try {
        const entries = await workspace.listDir('');
        for (const e of entries.slice(0, 14)) hints.push(e.name);
      } catch {
        /* no workspace open */
      }
      return hints;
    },
  });

  // Beast mode: the ONLY place where the real process killer is wired. The safety guard lives in BeastModeService.
  const beast = new BeastModeService({
    listProcesses: listProcessesWin,
    kill: (pid) => process.kill(pid),
    llm: {
      getBaseUrl: () => settings.get().serverUrl,
      getModel: () => server.getModel(),
      isOnline: () => server.getStatus().state === 'online',
      isAgentBusy: () => agent.getState().running,
    },
    rootPids: () => [process.pid, ...app.getAppMetrics().map((m) => m.pid)],
    qwenRoot: getQwenRoot,
    appDir: path.dirname(process.execPath),
    systemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    freeMem: () => os.freemem(),
    totalMem: () => os.totalmem(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });

  projects = new ProjectsService({
    settings,
    chats,
    agent,
    workspace,
    emitChanged: () => broadcast(PUSH.projectsChanged, null),
    onChatDeleted: (root, id) => void memory.removeChat(root, id),
  });

  const applyTheme = (theme: ThemeSetting): void => {
    nativeTheme.themeSource = theme;
    applyOverlay();
  };
  settings.onChange((next, prev) => {
    if (next.theme !== prev.theme) applyTheme(next.theme);
    if (
      next.vaultEnabled !== prev.vaultEnabled ||
      next.vaultPath !== prev.vaultPath ||
      JSON.stringify(next.vaultByProject) !== JSON.stringify(prev.vaultByProject)
    ) {
      void vault.select();
    }
    if (next.vaultSemantic !== prev.vaultSemantic || next.vaultEmbedModel !== prev.vaultEmbedModel) vault.onSettingsChanged();
  });
  nativeTheme.on('updated', applyOverlay);

  const rendererDir = path.join(__dirname, '../renderer');
  const rendererUrl = pathToFileURL(rendererDir).href.toLowerCase();
  const devOrigin = DEV_URL ? new URL(DEV_URL).origin.toLowerCase() : '';
  // Boundary-aware comparison (no raw startsWith: "renderer-x" and ":51730" must not match "renderer" / ":5173").
  const isTrustedUrl = (url: string): boolean => isTrustedRendererUrl(url, rendererUrl, devOrigin);

  registerIpc({
    settings,
    server,
    gpu,
    workspace,
    git,
    terminal,
    agent,
    vault,
    projects,
    voice,
    memory,
    beast,
    isTrustedUrl,
    app: {
      getInfo: (): AppInfo => {
        const qwenRoot = getQwenRoot();
        return {
          version: app.getVersion(),
          electron: process.versions.electron,
          platform: process.platform,
          qwenRoot,
          startScriptPath: qwenRoot ? path.join(qwenRoot, settings.get().startScript) : null,
          userData,
          portable: Boolean(process.env.PORTABLE_EXECUTABLE_DIR),
        };
      },
      setTheme: (theme) => {
        settings.update({ theme }); // listener applies nativeTheme + overlay
        applyTheme(theme);
      },
      revealPath: async (rel) => {
        const proj = rel ? settings.get().projects.find((p) => sameProject(p, rel)) : undefined;
        let abs: string;
        if (proj) {
          abs = path.resolve(proj);
        } else {
          const root = workspace.getRoot();
          if (!root) throw new Error('Nessun workspace aperto.');
          abs = rel === '' || rel === '.' ? root : resolveInside(root, rel);
        }
        const stat = await fs.promises.stat(abs).catch(() => null);
        if (!stat) throw new Error(`Percorso non trovato: ${rel}`);
        if (stat.isDirectory()) await shell.openPath(abs);
        else shell.showItemInFolder(abs);
      },
      pickFolder: async () => {
        const opts = { properties: ['openDirectory' as const], title: 'Apri cartella di lavoro' };
        const res = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
        return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
      },
      onRendererReady: () => {
        if (!SMOKE) return;
        if (smokeTimer) clearTimeout(smokeTimer);
        writeSmoke({
          ok: true,
          ts: Date.now(),
          version: app.getVersion(),
          electron: process.versions.electron,
          qwenRoot: getQwenRoot(),
        });
        app.exit(0);
      },
    },
  });

  // Allow microphone ('media') strictly for the trusted renderer (offline dictation); deny all other permissions.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'media' && isTrustedUrl(wc.getURL())));
  if (!DEV_URL) {
    session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
      cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } });
    });
  }

  await projects.start(process.env.CUCK_OPEN_WORKSPACE || null);
  void vault.select().finally(() => void memory.syncFromDisk()); // index vault then sync persistent memory + mirror
  createWindow(gpu);
  server.startPolling();

  const cleanup = (): void => {
    gpu.stop();
    server.dispose();
    terminal.killAll();
    agent.stop();
    vault.dispose();
    projects?.dispose();
  };
  app.on('before-quit', cleanup);
}

function createWindow(gpu: GpuMonitor): void {
  const theme = OVERLAY[themeKey()];
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: 'cuckCoDe',
    backgroundColor: theme.background,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: theme.color, symbolColor: theme.symbolColor, height: 44 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  mainWindow = win;

  win.once('ready-to-show', () => win.show());
  win.on('show', () => gpu.start());
  win.on('restore', () => gpu.start());
  win.on('hide', () => gpu.stop());
  win.on('minimize', () => gpu.stop());
  win.on('closed', () => {
    gpu.stop();
    if (mainWindow === win) mainWindow = null;
  });

  const wc = win.webContents;
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    try {
      if (new URL(url).protocol === 'https:') void shell.openExternal(url);
    } catch {
      /* ignore malformed URLs */
    }
    return { action: 'deny' };
  });

  if (SMOKE) {
    smokeTimer = setTimeout(() => smokeFail('timeout: il renderer non ha chiamato app:rendererReady entro 25 s'), SMOKE_TIMEOUT_MS);
    wc.on('did-fail-load', (_e, code, desc, url) => smokeFail(`did-fail-load ${code} ${desc} ${url}`));
    wc.on('render-process-gone', (_e, details) => smokeFail(`render-process-gone: ${details.reason}`));
  }

  if (DEV_URL) void win.loadURL(DEV_URL);
  else void win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

if (ISOLATED || app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(boot).catch((err: unknown) => {
    if (SMOKE) smokeFail(`boot error: ${(err as Error).message}`);
    else {
      dialog.showErrorBox('cuckCoDe', `Avvio non riuscito: ${(err as Error).message}`);
      app.exit(1);
    }
  });
} else {
  app.quit();
}
