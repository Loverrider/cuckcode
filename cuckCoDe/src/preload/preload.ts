// Sandboxed preload: exposes window.cuck (CuckApi). Only 'electron' may be imported at runtime;
// ../shared/ipc is bundled inline by esbuild (constants only).
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { PUSH, type CuckApi, type Unsubscribe } from '../shared/ipc';

const invoke = <T>(namespace: string, method: string, ...args: unknown[]): Promise<T> =>
  ipcRenderer.invoke(`${namespace}:${method}`, ...args) as Promise<T>;

/** Subscribes to a push channel; the renderer only ever sees the payload, never the IpcRendererEvent. */
function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  if (typeof cb !== 'function') return () => undefined;
  const listener = (_event: unknown, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api = {
  app: {
    getInfo: () => invoke('app', 'getInfo'),
    rendererReady: () => ipcRenderer.send('app:rendererReady'),
    setTheme: (theme) => invoke('app', 'setTheme', theme),
    revealPath: (path) => invoke('app', 'revealPath', path),
    getPathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
  },
  settings: {
    get: () => invoke('settings', 'get'),
    update: (patch) => invoke('settings', 'update', patch),
  },
  dialog: {
    pickFolder: () => invoke('dialog', 'pickFolder'),
  },
  server: {
    getStatus: () => invoke('server', 'getStatus'),
    start: () => invoke('server', 'start'),
    stop: () => invoke('server', 'stop'),
    restart: () => invoke('server', 'restart'),
    getLogs: () => invoke('server', 'getLogs'),
    clearLogs: () => invoke('server', 'clearLogs'),
    onStatus: (cb) => subscribe(PUSH.serverStatus, cb),
    onLog: (cb) => subscribe(PUSH.serverLog, cb),
  },
  gpu: {
    get: () => invoke('gpu', 'get'),
    onStats: (cb) => subscribe(PUSH.gpuStats, cb),
  },
  workspace: {
    open: (path) => invoke('workspace', 'open', path),
    getActive: () => invoke('workspace', 'getActive'),
    listDir: (relDir) => invoke('workspace', 'listDir', relDir),
    readFile: (relPath) => invoke('workspace', 'readFile', relPath),
    writeFile: (relPath, content) => invoke('workspace', 'writeFile', relPath, content),
    onChanged: (cb) => subscribe(PUSH.workspaceChanged, cb),
  },
  git: {
    status: () => invoke('git', 'status'),
    diff: (path) => invoke('git', 'diff', path),
    branches: () => invoke('git', 'branches'),
    stage: (paths) => invoke('git', 'stage', paths),
    unstage: (paths) => invoke('git', 'unstage', paths),
    commit: (message, opts) => invoke('git', 'commit', message, opts),
    discard: (paths) => invoke('git', 'discard', paths),
    discardAll: () => invoke('git', 'discardAll'),
    listWorktrees: () => invoke('git', 'listWorktrees'),
    createWorktree: (opts) => invoke('git', 'createWorktree', opts),
    switchWorktree: (path) => invoke('git', 'switchWorktree', path),
    removeWorktree: (path, opts) => invoke('git', 'removeWorktree', path, opts),
    mergeWorktree: (path, opts) => invoke('git', 'mergeWorktree', path, opts),
  },
  terminal: {
    run: (command) => invoke('terminal', 'run', command),
    kill: (id) => invoke('terminal', 'kill', id),
    onData: (cb) => subscribe(PUSH.terminalData, cb),
    onExit: (cb) => subscribe(PUSH.terminalExit, cb),
  },
  agent: {
    getState: () => invoke('agent', 'getState'),
    getMessages: () => invoke('agent', 'getMessages'),
    submit: (text) => invoke('agent', 'submit', text),
    setMode: (mode) => invoke('agent', 'setMode', mode),
    setThink: (think) => invoke('agent', 'setThink', think),
    setAutoApprove: (on) => invoke('agent', 'setAutoApprove', on),
    respondApproval: (messageId, decision) => invoke('agent', 'respondApproval', messageId, decision),
    stop: () => invoke('agent', 'stop'),
    removeQueued: (id) => invoke('agent', 'removeQueued', id),
    clearQueue: () => invoke('agent', 'clearQueue'),
    approvePlan: () => invoke('agent', 'approvePlan'),
    compact: () => invoke('agent', 'compact'),
    clear: () => invoke('agent', 'clear'),
    undoPrompt: (messageId) => invoke('agent', 'undoPrompt', messageId),
    save: (name) => invoke('agent', 'save', name),
    resume: (name) => invoke('agent', 'resume', name),
    listSessions: () => invoke('agent', 'listSessions'),
    onEvent: (cb) => subscribe(PUSH.agentEvent, cb),
  },
  projects: {
    list: () => invoke('projects', 'list'),
    add: (path) => invoke('projects', 'add', path),
    remove: (root) => invoke('projects', 'remove', root),
    listChats: (root) => invoke('projects', 'listChats', root),
    getActiveChat: () => invoke('projects', 'getActiveChat'),
    newChat: (root) => invoke('projects', 'newChat', root),
    openChat: (root, chatId) => invoke('projects', 'openChat', root, chatId),
    renameChat: (root, chatId, title) => invoke('projects', 'renameChat', root, chatId, title),
    deleteChat: (root, chatId) => invoke('projects', 'deleteChat', root, chatId),
    setCollapsed: (root, collapsed) => invoke('projects', 'setCollapsed', root, collapsed),
    onChanged: (cb) => subscribe<void>(PUSH.projectsChanged, () => cb()),
  },
  vault: {
    getInfo: () => invoke('vault', 'getInfo'),
    link: (path, scope) => invoke('vault', 'link', path, scope),
    unlinkProject: () => invoke('vault', 'unlinkProject'),
    reindex: () => invoke('vault', 'reindex'),
    search: (query, area) => invoke('vault', 'search', query, area),
    suggest: (prefix) => invoke('vault', 'suggest', prefix),
    readNote: (path, heading) => invoke('vault', 'readNote', path, heading),
    getTurnContext: () => invoke('vault', 'getTurnContext'),
    openInObsidian: (path) => invoke('vault', 'openInObsidian', path),
    setPinned: (id, pinned) => invoke('vault', 'setPinned', id, pinned),
    setExcluded: (id, excluded) => invoke('vault', 'setExcluded', id, excluded),
    listLessons: () => invoke('vault', 'listLessons'),
    saveLesson: (id) => invoke('vault', 'saveLesson', id),
    discardLesson: (id) => invoke('vault', 'discardLesson', id),
    inspectNote: (filePath) => invoke('vault', 'inspectNote', filePath),
    goalFromNote: (filePath, opts) => invoke('vault', 'goalFromNote', filePath, opts),
    onEvent: (cb) => subscribe(PUSH.vaultEvent, cb),
  },
  voice: {
    getStatus: () => invoke('voice', 'getStatus'),
    transcribe: (wavBase64, opts) => invoke('voice', 'transcribe', wavBase64, opts),
  },
  beast: {
    scan: () => invoke('beast', 'scan'),
    kill: (scanId, keys) => invoke('beast', 'kill', scanId, keys),
    cancel: () => invoke('beast', 'cancel'),
  },
  memory: {
    getSnapshot: () => invoke('memory', 'getSnapshot'),
    search: (query, projectRoot) => invoke('memory', 'search', query, projectRoot),
    addFact: (input) => invoke('memory', 'addFact', input),
    deleteFact: (id) => invoke('memory', 'deleteFact', id),
    sync: () => invoke('memory', 'sync'),
    onChanged: (cb) => subscribe<void>(PUSH.memoryChanged, () => cb()),
  },
} satisfies CuckApi;

contextBridge.exposeInMainWorld('cuck', api);
