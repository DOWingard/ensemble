// Asked before the open project is left with unsaved work (a new project, another project, Close
// project, the application closing, a Rekord export taking the window): save it, discard what is
// unsaved, or stay. A draft is saved under a name; discarding a draft removes it. Also asked
// before a new voiceover from Rekord replaces the project's: the replacement starts from the last
// save, so unsaved work is saved or discarded first (a draft can only be saved).
import {useState, type FormEvent} from 'react';
import {clog} from '../../log';
import {useStudio, type LeaveReason} from '../../store';

const BEFORE: Record<LeaveReason, string> = {
  new: 'before starting a new project',
  open: 'before opening another project',
  close: 'before closing it',
  quit: 'before Ensemble closes',
  handoff: 'before the new project from Rekord opens',
  revoice: 'before the new voiceover from Rekord replaces its voiceover',
};

export function Unsaved() {
  const view = useStudio((s) => s.view);
  const leave = useStudio((s) => s.leave);
  const draft = !!view?.project.draft;
  const building = view?.project.build.state === 'running';
  // A saved project returns to its last save only once its build has finished.
  const unfinished = !!view && view.project.build.state !== 'done';
  const agentBusy = !!view?.agent.busy;
  // A draft's Save asks for its name in place.
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState(() => view?.project.name ?? '');
  const [busy, setBusy] = useState<'save' | 'discard' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!view || !leave) return null;
  const revoice = leave.reason === 'revoice';

  const answer = async (a: 'save' | 'discard' | 'cancel') => {
    if (busy) return;
    if (a === 'cancel') return void useStudio.getState().answerLeave('cancel');
    if (a === 'save' && draft && !naming) {
      setNaming(true);
      setError(null);
      return;
    }
    if (a === 'save' && draft && !name.trim()) return;
    setBusy(a);
    setError(null);
    try {
      await useStudio.getState().answerLeave(a, name.trim());
    } catch (e) {
      // The store has logged it; the question stays open.
      setError(`${a === 'save' ? 'Could not save the project' : 'Could not discard'}: ${e instanceof Error ? e.message : String(e)}`);
      setBusy(null);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    clog('debug', 'unsaved', 'name submitted', {chars: name.trim().length});
    void answer('save');
  };

  const what = draft
    ? building
      ? 'It has never been saved, and its build is still running.'
      : 'It has never been saved.'
    : agentBusy
      ? 'It has changes since its last save, and the agent is still working in it.'
      : building
        ? 'It has changes since its last save, and its build is still running.'
        : 'It has changes since its last save.';
  const discardMeans = draft
    ? building
      ? 'Discarding stops the build and deletes the project with everything made in it. Files already exported stay where they are.'
      : 'Discarding deletes the project with everything made in it. Files already exported stay where they are.'
    : building
      ? 'Changes cannot be discarded while the build is running.'
      : unfinished
        ? 'Changes cannot be discarded until the build of this project has finished.'
        : agentBusy
        ? 'Discarding stops the agent and returns the project to its last save.'
        : 'Discarding returns the project to its last save.';
  const saveMeans = draft
    ? building
      ? 'Saving keeps the project; the build carries on.'
      : null
    : building || agentBusy
      ? 'Saving keeps what is finished so far; what is still being changed counts as unsaved until you save again.'
      : null;

  return (
    <div className="ov-stage">
      <form className="ov-card ov-saveas" role="alertdialog" aria-modal="true" aria-labelledby="ov-unsaved-title" aria-busy={busy !== null} onSubmit={submit}>
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="ov-unsaved-title">{revoice ? `Save changes to “${view.project.name}” before the new voiceover?` : draft ? 'Save this project?' : 'Save the changes?'}</h1>
            {revoice ? (
              <p>
                {draft
                  ? 'This project has never been saved. Save it to take the new voiceover.'
                  : "A new voiceover from Rekord is about to replace this project's voiceover. Afterwards, Discard changes returns to the last save, so what is unsaved now has to be saved or discarded first."}
              </p>
            ) : (
              <>
                <p>
                  “{view.project.name}” is open. {what} Choose what to do with it {BEFORE[leave.reason]}.
                </p>
                <p>
                  {discardMeans}
                  {saveMeans ? ` ${saveMeans}` : ''}
                </p>
              </>
            )}
          </div>
        </header>
        <fieldset className="ov-fieldset" disabled={busy !== null}>
          {naming && (
            <label className="ov-field">
              <span className="ov-label">Project name</span>
              <input className="en-input" autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} />
            </label>
          )}
          {error && (
            <div className="ov-form-error" role="alert">
              {error}
            </div>
          )}
          <div className="ov-actions">
            <button type="button" className="en-btn en-btn-lg" onClick={() => void answer('cancel')}>
              Cancel
            </button>
            {!(revoice && draft) && (
              <button type="button" className="en-btn en-btn-lg" id="ov-unsaved-discard" disabled={!draft && unfinished} onClick={() => void answer('discard')}>
                {busy === 'discard' ? 'Discarding…' : 'Discard unsaved changes'}
              </button>
            )}
            <button type="submit" className="en-btn en-btn-primary en-btn-lg" id="ov-unsaved-save" data-autofocus disabled={naming && !name.trim()}>
              {busy === 'save' ? 'Saving…' : 'Save project'}
            </button>
          </div>
        </fieldset>
      </form>
    </div>
  );
}
