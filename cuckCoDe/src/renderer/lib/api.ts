import type { CuckApi } from '../../shared/ipc';

/** Real preload bridge when present, otherwise the in-browser mock (preview / visual gate). */
export const isMock: boolean = typeof window.cuck === 'undefined';

let impl: CuckApi | undefined = window.cuck;

/**
 * Resolves to the active bridge. In Electron `window.cuck` already exists; in a plain browser (preview / visual gate)
 * the mock is loaded on demand so it stays out of the production bundle's main chunk. Call (and await) it before render.
 */
export async function installApi(): Promise<void> {
  if (impl) return;
  const { createMockApi } = await import('./mock-api');
  impl = createMockApi();
}

/** Stable handle for every consumer: forwards to the bridge installed by `installApi` (or the preload one). */
export const api: CuckApi = new Proxy({} as CuckApi, {
  get(_target, prop) {
    if (!impl) throw new Error('API non inizializzata: installApi() deve completare prima del render.');
    return impl[prop as keyof CuckApi];
  },
});
