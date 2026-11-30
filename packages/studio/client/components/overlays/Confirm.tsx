// A yes/no question over the page (store.askConfirm). Cancel has the focus, so Enter on its own
// never confirms; Esc is Cancel (handled by the overlay layer).
import {useStudio} from '../../store';

export function Confirm() {
  const req = useStudio((s) => s.confirm);
  if (!req) return null;
  const answer = (ok: boolean) => useStudio.getState().answerConfirm(ok);
  return (
    <div className="ov-stage">
      <div id="confirm-dialog" className="ov-card ov-confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="confirm-title">{req.title}</h1>
            <p id="confirm-body">{req.body}</p>
          </div>
        </header>
        <div className="ov-actions ov-confirm-actions">
          <button type="button" id="confirm-cancel" className="en-btn en-btn-lg" data-autofocus onClick={() => answer(false)}>
            {req.cancelLabel ?? 'Cancel'}
          </button>
          <button type="button" id="confirm-ok" className={`en-btn en-btn-lg ${req.danger ? 'en-btn-danger' : 'en-btn-primary'}`} onClick={() => answer(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
