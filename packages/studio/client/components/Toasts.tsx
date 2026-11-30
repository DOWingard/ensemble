// Notification stack (bottom-right). Info notices auto-dismiss; errors stay until closed. Export
// notices carry an action (show the export in its folder).
import {useStudio, type Toast} from '../store';
import {clog} from '../log';
import './Toasts.css';

// The mark tells the level by shape: a ring with "i", a ring with "!", a disc with "!".
const MARK: Record<Toast['level'], string> = {info: 'i', warn: '!', error: '!'};

function ToastItem({toast}: {toast: Toast}) {
  const dismiss = useStudio((s) => s.dismissToast);
  const revealProject = useStudio((s) => s.revealProject);
  const revealExport = useStudio((s) => s.revealExport);
  const runAction = () => {
    const a = toast.action;
    if (!a) return;
    clog('info', 'toasts', 'toast action', {kind: a.kind, path: a.path});
    if (a.kind === 'reveal-export') void revealExport(a.projectId);
    else void revealProject(a.projectId);
    dismiss(toast.id);
  };
  return (
    <div className={`toast toast-${toast.level} en-banner`} data-level={toast.level} role={toast.level === 'error' ? 'alert' : 'status'}>
      <span className="en-mark" aria-hidden>
        {MARK[toast.level]}
      </span>
      <div className="toast-body">
        <div className="toast-text">{toast.text}</div>
        {toast.action && (
          <button type="button" className="en-link toast-action" onClick={runAction}>
            {toast.action.label}
          </button>
        )}
      </div>
      <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => dismiss(toast.id)}>
        ×
      </button>
    </div>
  );
}

export function Toasts() {
  const toasts = useStudio((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite" aria-relevant="additions">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}
