// Minimal Electron host for UI previews: loads the built renderer WITHOUT preload,
// so the renderer falls back to its mock API (src/renderer/lib/mock-api.ts).
const { app, BrowserWindow } = require('electron');
const path = require('node:path');

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    x: 0,
    y: 0,
    useContentSize: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f5f5f7', symbolColor: '#1d1d1f', height: 44 },
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, '..', 'dist', 'renderer', 'index.html'));
});

app.on('window-all-closed', () => app.quit());
