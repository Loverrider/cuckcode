import { ExternalLink } from 'lucide-react';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { useStore } from '../../lib/store';
import { Button } from './Button';
import { IconButton } from './IconButton';

/** "Apri in Obsidian" for a note of the active vault (vault-relative path). `icon` = compact icon-only button. */
export function OpenInObsidian({ path, variant = 'text', className }: { path: string; variant?: 'text' | 'icon'; className?: string }) {
  const toast = useStore((s) => s.toast);
  const open = () => void api.vault.openInObsidian(path).catch((e: unknown) => toast('error', cleanError(e)));
  return variant === 'icon' ? (
    <IconButton icon={ExternalLink} label="Apri in Obsidian" className={className} onClick={open} data-testid="open-in-obsidian" />
  ) : (
    <Button variant="ghost" icon={ExternalLink} className={className} onClick={open} data-testid="open-in-obsidian">
      Apri in Obsidian
    </Button>
  );
}
