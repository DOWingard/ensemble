// Shown when an export cannot start because the video export folder is unusable (a drive that was
// unplugged, permissions that changed). Nothing has been rendered or written yet; the user picks
// where this export goes, or cancels. The export never moves to another folder on its own.
import {useState} from 'react';
import {clog} from '../../log';
import {useStudio} from '../../store';

export function ExportFolder() {
  const problem = useStudio((s) => s.exportFolderProblem);
  const [busy, setBusy] = useState<'default' | 'choose' | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!problem) return null;

  const cancel = () => {
    clog('info', 'export-folder', 'export cancelled at the folder dialog', {folder: problem.folder});
    useStudio.getState().dismissExportFolderProblem();
  };
  const useDefault = async () => {
    setBusy('default');
    setError(null);
    clog('info', 'export-folder', 'exporting to the default folder this once', {unavailable: problem.folder});
    await useStudio.getState().exportMp4({useDefaultFolder: true});
    setBusy(null);
  };
  const choose = async () => {
    setBusy('choose');
    setError(null);
    try {
      const picked = await useStudio.getState().chooseExportFolder();
      if (picked === 'cancelled') return;
      if (picked !== 'ok') return setError(picked);
      await useStudio.getState().exportMp4();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ov-stage">
      <div className="ov-card ov-saveas" role="alertdialog" aria-modal="true" aria-labelledby="ov-exportfolder-title" aria-busy={busy !== null}>
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="ov-exportfolder-title">The export folder is unavailable</h1>
            <p>
              <code>{problem.folder}</code>
            </p>
            <p>{problem.reason}. Nothing has been rendered or written yet.</p>
          </div>
        </header>
        <fieldset className="ov-fieldset" disabled={busy !== null}>
          {error && (
            <div className="ov-form-error" role="alert">
              {error}
            </div>
          )}
          <div className="ov-actions">
            <button type="button" className={`en-btn en-btn-lg${problem.custom ? ' en-btn-ghost' : ''}`} onClick={cancel}>
              Cancel
            </button>
            <button type="button" className={`en-btn en-btn-lg${problem.custom ? '' : ' en-btn-primary'}`} data-autofocus onClick={() => void choose()}>
              {busy === 'choose' ? 'Choosing…' : 'Choose another folder…'}
            </button>
            {problem.custom && (
              <button type="button" className="en-btn en-btn-primary en-btn-lg" onClick={() => void useDefault()}>
                {busy === 'default' ? 'Starting…' : 'Export to the default folder this once'}
              </button>
            )}
          </div>
        </fieldset>
      </div>
    </div>
  );
}
