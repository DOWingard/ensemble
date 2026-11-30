// The job that fills the Channelverse from the adopted style's sheet, as a strip above the cards:
// what it is doing, with Stop while it works and Resume or Retry once it stopped. Also the busy
// mark on the Channelverse tab while the job or the Channelverse's agent works.
import {useEffect} from 'react';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {buildShown, verseWorking} from '../../store/verse';
import {Hourglass} from '../Hourglass';
import {BUILD_ACTION_LABEL, buildText} from './verseUtils';

export function BuildStrip() {
  const job = useStudio((s) => s.verseBuild);
  const ask = useStudio((s) => s.verseBuildAsk);
  if (!job || !buildShown(job)) return null;
  const {text, action} = buildText(job);
  const working = job.state === 'planning' || job.state === 'running';
  const failed = job.state === 'failed' || (job.state === 'done' && job.failed > 0);
  const run = () => {
    if (!action) return;
    clog('info', 'verse', 'build strip action', {action, job: job.id, state: job.state});
    const s = useStudio.getState();
    void (action === 'stop' ? s.stopVerseBuild() : s.resumeVerseBuild());
  };
  return (
    <div className={`verse-build${failed ? ' is-failed' : ''}`} role="status" aria-live="polite" data-state={job.state}>
      {working ? <Hourglass size={16} tone="agent" /> : null}
      <span className="verse-build-main">
        <span className="verse-build-text">{text}</span>
        {working && job.activity ? <span className="verse-build-activity">{job.activity}</span> : null}
      </span>
      {action ? (
        <button
          type="button"
          className={`en-btn en-btn-sm${action === 'stop' ? ' en-btn-ghost' : ''}`}
          disabled={ask !== null}
          title={ask !== null ? 'Waiting for the build to answer' : undefined}
          onClick={run}
        >
          {BUILD_ACTION_LABEL[action]}
        </button>
      ) : null}
    </div>
  );
}

/** The busy mark on the Channelverse tab. Mounted with the top bar, so it also fetches the build
 * job once: a build that runs when the page loads is marked before any event arrives. */
export function VerseBusyBadge() {
  const busy = useStudio(verseWorking);
  useEffect(() => {
    void useStudio.getState().loadVerseBuild();
  }, []);
  if (!busy) return null;
  return (
    <span className="tab-badge" title="The Channelverse agent is working">
      <Hourglass size={12} tone="agent" label="The Channelverse agent is working" />
    </span>
  );
}
