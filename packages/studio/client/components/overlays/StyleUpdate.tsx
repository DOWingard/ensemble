// File → "Update to the current style": shows which style the project has and which the profile
// has now, and moves the project to the profile's on confirmation. The change is one undo step;
// every clip re-renders because its key includes the style.
import {useEffect, useState} from 'react';
import type {StyleResponse} from '../../../shared/types';
import {api} from '../../api';
import {clog} from '../../log';
import {useStudio} from '../../store';

const short = (hash: string) => hash.slice(0, 12);

export function StyleUpdate() {
  const projectId = useStudio((s) => s.view?.project.id ?? null);
  const [info, setInfo] = useState<StyleResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    api.projectStyle(projectId).then(
      (r) => alive && setInfo(r),
      (e) => {
        clog('error', 'style-update', 'could not read the project style', {projectId}, e);
        if (alive) setError(`Could not read the project's style: ${(e as Error).message}`);
      },
    );
    return () => {
      alive = false;
    };
  }, [projectId]);

  if (!projectId) return null;
  const close = () => useStudio.getState().setOverlay(null);
  const same = info !== null && info.hash === info.current.hash;
  const update = async () => {
    setBusy(true);
    setError(null);
    try {
      await useStudio.getState().updateStyle();
    } catch (e) {
      clog('error', 'style-update', 'style update failed', {projectId}, e);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ov-stage">
      <div className="ov-card ov-saveas" role="alertdialog" aria-modal="true" aria-labelledby="ov-style-title" aria-busy={busy}>
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="ov-style-title">Update to the current style</h1>
            {info === null && !error && <p>Reading the project's style…</p>}
            {info !== null && same && (
              <p>
                This project already has the current style of “{info.current.profile}” (<code>{short(info.hash)}</code>).
              </p>
            )}
            {info !== null && !same && (
              <>
                <p>
                  This project has {info.pinnedAt ? <>the style of “{info.profile}” as it was on {new Date(info.pinnedAt).toLocaleDateString()}</> : 'its own copy of the style'} (<code>{short(info.hash)}</code>).
                </p>
                <p>
                  The current style of “{info.current.profile}” is <code>{short(info.current.hash)}</code>.
                </p>
                <p>Updating replaces the project's style and renders every clip again. Edit → Undo last change brings the old style back.</p>
              </>
            )}
          </div>
        </header>
        <fieldset className="ov-fieldset" disabled={busy}>
          {error && (
            <div className="ov-form-error" role="alert">
              {error}
            </div>
          )}
          <div className="ov-actions">
            <button type="button" className="en-btn en-btn-lg" data-autofocus={same || info === null ? true : undefined} onClick={close}>
              {same ? 'Close' : 'Cancel'}
            </button>
            {info !== null && !same && (
              <button type="button" className="en-btn en-btn-primary en-btn-lg" data-autofocus onClick={() => void update()}>
                {busy ? 'Updating…' : 'Update the style'}
              </button>
            )}
          </div>
        </fieldset>
      </div>
    </div>
  );
}
