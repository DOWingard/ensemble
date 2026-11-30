// Save As dialog. A draft (never saved) is saved in place under the name given here. A saved
// project is copied under the name: the copy becomes the open project and the original returns to
// its last save.
import {useState, type FormEvent} from 'react';
import {clog} from '../../log';
import {useStudio} from '../../store';

export function SaveAs() {
  const view = useStudio((s) => s.view);
  const draft = !!view?.project.draft;
  const [name, setName] = useState(() => (view ? (view.project.draft ? view.project.name : `${view.project.name} copy`) : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await useStudio.getState().saveProjectAs(name.trim());
    } catch (err) {
      // The store has logged it; keep the dialog open so the user can retry or cancel.
      setError(`${draft ? 'Could not save the project' : 'Could not save a copy'}: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
    }
  };

  const cancel = () => {
    clog('debug', 'save-as', 'cancelled');
    useStudio.getState().setOverlay(null);
  };

  return (
    <div className="ov-stage">
      <form className="ov-card ov-saveas" role="dialog" aria-modal="true" aria-labelledby="ov-saveas-title" aria-busy={busy} onSubmit={(e) => void submit(e)}>
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="ov-saveas-title">{draft ? 'Save project' : 'Save as'}</h1>
            <p>
              {draft
                ? 'This project has not been saved yet. Give it a name to keep it.'
                : `Saves a full copy of “${view?.project.name}” as it is now under a new name and continues in the copy. The original returns to its last save.`}
            </p>
          </div>
        </header>
        <fieldset className="ov-fieldset" disabled={busy}>
          <label className="ov-field">
            <span className="ov-label">{draft ? 'Project name' : 'New project name'}</span>
            <input className="en-input" data-autofocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} />
          </label>
          {error && (
            <div className="ov-form-error" role="alert">
              {error}
            </div>
          )}
          <div className="ov-actions">
            <button type="button" className="en-btn en-btn-lg" onClick={cancel}>
              Cancel
            </button>
            <button type="submit" className="en-btn en-btn-primary en-btn-lg" disabled={busy || !name.trim()}>
              {busy ? (draft ? 'Saving…' : 'Saving copy…') : draft ? 'Save' : 'Save copy'}
            </button>
          </div>
        </fieldset>
      </form>
    </div>
  );
}
