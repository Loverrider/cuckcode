import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/base.css';
import './components/ui/ui.css';
import './components/toolbar.css';
import './components/sidebar/sidebar.css';
import './components/chat/chat.css';
import './components/panels/panels.css';
import './components/drawer.css';
import './components/panels/vault.css';
import { App } from './App';
import { installApi } from './lib/api';

// Resolve the theme before the first paint (inline scripts are blocked by the CSP).
const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
document.documentElement.dataset.theme = dark ? 'dark' : 'light';

// Electron: window.cuck exists, resolves immediately. Browser preview: loads the lazy mock chunk first.
void installApi().then(() => createRoot(document.getElementById('root')!).render(<App />));
