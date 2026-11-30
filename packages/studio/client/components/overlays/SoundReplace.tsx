// Asks before a sound run replaces the sounds the sound designer placed. Cancel has the focus, so
// Enter on its own never replaces; Esc is Cancel (the overlay layer closes the dialog, and closing
// it unanswered answers no).
import {useEffect, useRef} from 'react';
import {clog} from '../../log';
import {registerOverlay, type OverlayDialogProps} from './registry';

export type SoundReplaceProps = {answer(ok: boolean): void};

const answerOf = (props: unknown): ((ok: boolean) => void) | null => {
  const answer = (props as Partial<SoundReplaceProps> | null)?.answer;
  return typeof answer === 'function' ? answer : null;
};

export function SoundReplace({close, props}: OverlayDialogProps) {
  const answer = answerOf(props);
  const answered = useRef(false);
  const reply = (ok: boolean) => {
    answered.current = true;
    answer?.(ok);
    close();
  };
  // Closed without an answer (Esc, another dialog): the sounds are kept.
  useEffect(
    () => () => {
      if (!answered.current) answer?.(false);
    },
    [answer],
  );
  useEffect(() => {
    if (!answer) clog('error', 'sound', 'the replace question was opened without an answer callback');
  }, [answer]);
  return (
    <div className="ov-stage">
      <div id="sound-replace-dialog" className="ov-card ov-confirm" role="alertdialog" aria-modal="true" aria-labelledby="sound-replace-title" aria-describedby="sound-replace-body">
        <header className="ov-head">
          <div className="ov-head-text">
            <h1 id="sound-replace-title">Replace the sound designer's sounds?</h1>
            <p id="sound-replace-body">The sounds the sound designer placed in these scenes are removed and made again. Sounds you asked for in the chat or imported are kept.</p>
          </div>
        </header>
        <div className="ov-actions ov-confirm-actions">
          <button type="button" className="en-btn en-btn-lg" data-autofocus onClick={() => reply(false)}>
            Cancel
          </button>
          <button type="button" className="en-btn en-btn-lg en-btn-primary" onClick={() => reply(true)}>
            Replace
          </button>
        </div>
      </div>
    </div>
  );
}

registerOverlay('soundReplace', SoundReplace);
