import { AlertTriangle, CheckCircle2, Info, XCircle, X } from 'lucide-react';
import { useStore } from '../../lib/store';
import { Ic } from './Ic';

const ICONS = { info: Info, success: CheckCircle2, warn: AlertTriangle, error: XCircle } as const;

export function ToastHost() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  return (
    <div className="toast-host" role="region" aria-label="Notifiche" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.level}`} role={t.level === 'error' ? 'alert' : 'status'}>
          <Ic icon={ICONS[t.level]} className="toast-icon" />
          <span className="toast-text">{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                t.action?.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="Chiudi notifica" onClick={() => dismiss(t.id)}>
            <Ic icon={X} size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
