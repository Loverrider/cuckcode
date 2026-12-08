// Electron prefixes rejected invoke() errors with "Error invoking remote method 'x:y': Error: ".
const REMOTE_PREFIX = /^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/;

export function cleanError(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  return raw.replace(REMOTE_PREFIX, '').trim() || 'Errore sconosciuto';
}
