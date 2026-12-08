import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cx } from '../../lib/cx';
import { Ic } from './Ic';

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  icon?: LucideIcon;
  children?: ReactNode;
}

export function Button({ variant = 'secondary', icon, className, children, type = 'button', ...rest }: Props) {
  return (
    <button type={type} className={cx('btn', `btn-${variant}`, className)} {...rest}>
      {icon && <Ic icon={icon} />}
      {children && <span className="btn-label">{children}</span>}
    </button>
  );
}
