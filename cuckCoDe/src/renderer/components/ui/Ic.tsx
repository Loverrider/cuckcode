import type { LucideIcon } from 'lucide-react';

/** Lucide icon at the house size (16px, stroke 1.75). */
export function Ic({ icon: Icon, size = 16, className }: { icon: LucideIcon; size?: number; className?: string }) {
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" className={className} focusable="false" />;
}
