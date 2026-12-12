// Pure formatter of the semantic search status line shown under the Vault switches.
import type { VaultSemanticStatus } from './types';

export function formatSemanticStatus(s: VaultSemanticStatus | null | undefined): string {
  const head = 'Ricerca semantica: ';
  switch (s?.state) {
    case 'starting':
      return `${head}avvio…`;
    case 'indexing':
      return `${head}indicizzazione ${s.done ?? 0}/${s.total ?? 0}`;
    case 'ready':
      return `${head}pronta (${s.sections ?? 0} sezioni${s.model ? `, modello ${s.model}` : ''})`;
    case 'unavailable':
      return `${head}non disponibile: ${s.reason ?? 'motivo sconosciuto'}`;
    default:
      return `${head}spenta`;
  }
}
