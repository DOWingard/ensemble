// Progress of the sound stage: a line under the build steps (with the way to finish a build that
// waits for it), and a top-bar chip while a run works outside a build or holds the build's last
// step. Both read the stage's state from the project's build state.
import {useState} from 'react';
import type {SoundProgress} from '../../shared/sound';
import {useStudio} from '../store';
import {registerStatusChip} from '../topbar';
import {stopSound} from './actions';

/** Scenes that got sounds: neither left silent nor failed. */
const filled = (s: SoundProgress) => Math.max(0, s.total - s.silent - s.failed.length);

/** The line of the Building overlay; nothing without a sound stage. */
export function SoundLine({projectId, sound, holding}: {projectId: string; sound: SoundProgress | undefined; holding: boolean}) {
  const [stopping, setStopping] = useState(false);
  if (!sound) return null;
  if (sound.state === 'running' && holding) {
    // The build's step text already says what it waits for; this is the way not to wait.
    return (
      <div className="bd-sound" data-project={projectId}>
        <button
          type="button"
          className="en-btn"
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            void stopSound();
          }}
        >
          {stopping ? 'Stopping…' : 'Finish without the remaining sounds'}
        </button>
      </div>
    );
  }
  const text =
    sound.state === 'running'
      ? `Sound effects · ${sound.done} of ${sound.total} scenes`
      : sound.state === 'done'
        ? `Sound effects · ${sound.placed} sounds in ${filled(sound)} scenes`
        : sound.state === 'stopped'
          ? `Sound effects · stopped at ${sound.done} of ${sound.total} scenes`
          : `Sound effects · not added: ${sound.error ?? 'unknown error'}`;
  return (
    <div className="bd-sound" data-project={projectId}>
      {text}
    </div>
  );
}

/** The top-bar chip of a sound run that works outside a build, or that a build waits for; a click
 * stops it (finished scenes keep their sounds). */
export function SoundChip() {
  const sound = useStudio((s) => s.view?.project.build.sound);
  const buildRunning = useStudio((s) => s.view?.project.build.state === 'running');
  const stopping = useStudio((s) => s.soundRequest === 'stop');
  if (sound?.state !== 'running' || (buildRunning && !sound.holdingBuild)) return null;
  return (
    <button
      type="button"
      className="en-tag en-tag-accent en-agent en-num tb-sound-chip"
      disabled={stopping}
      title={stopping ? 'Stopping…' : 'Sound effects are being added. Click to stop; finished scenes keep their sounds.'}
      onClick={() => void stopSound()}
    >
      Sound {sound.done}/{sound.total}
    </button>
  );
}

registerStatusChip(SoundChip, {id: 'sound', order: 300});
