// Front layer of the locked new-project card: a large hourglass with the build stage, detail line,
// progress and elapsed time; the upload progress before the project exists; and the failure state
// (error text, Retry, Back, and Open anyway when the build already wrote scenes).
import {useEffect, useRef, useState} from 'react';
import type {BuildStage} from '../../../shared/types';
import {useStudio} from '../../store';
import {SoundLine} from '../../sound/SoundProgress';
import {Hourglass} from '../Hourglass';
// Registers the voiceover replacement's dialog, status chip and host hook with the page.
import './Revoice';

type Step = {id: Exclude<BuildStage, 'queued'>; label: string};
const QUANT_STAGES: Step[] = [
  {id: 'prepare', label: 'Preparing audio'},
  {id: 'transcribe', label: 'Transcribing the narration'},
  {id: 'plan', label: 'Planning the scenes'},
  {id: 'align', label: 'Aligning beats to the voice'},
  {id: 'generate', label: 'Writing scenes'},
  {id: 'check', label: 'Checking scenes'},
  {id: 'finalize', label: 'Assembling the timeline'},
];
export const AUTO_STAGES: Step[] = [
  {id: 'prepare', label: 'Preparing audio'},
  {id: 'transcribe', label: 'Transcribing the narration'},
  {id: 'direct', label: 'Directing the treatment'},
  {id: 'align', label: 'Aligning beats to the voice'},
  {id: 'design', label: 'Designing the scenes'},
  {id: 'review', label: 'Waiting for your review'},
  {id: 'cast', label: 'Building the cast'},
  {id: 'generate', label: 'Writing scenes'},
  {id: 'check', label: 'Checking scenes'},
  {id: 'critic', label: 'Reviewing the cut'},
  {id: 'audit', label: 'Auditing continuity'},
  {id: 'finalize', label: 'Assembling the timeline'},
];
/** Builds that have not changed state for this long after opening get a way out. */
const STALL_MS = 10_000;

const fmtElapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

function useNow(active: boolean, everyMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs]);
  return now;
}

function Progress({value}: {value: number | null}) {
  return (
    <div className={`ov-progress${value === null ? ' indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(value * 100)}>
      <div className="ov-progress-fill" style={value === null ? undefined : {width: `${Math.max(2, Math.min(100, value * 100))}%`}} />
    </div>
  );
}

function Steps({stages, current, failed}: {stages: Step[]; current: BuildStage | undefined; failed: boolean}) {
  const idx = current ? stages.findIndex((s) => s.id === current) : -1;
  return (
    <ol className="ov-steps" aria-label="Build stages">
      {stages.map((s, i) => {
        const state = i < idx ? 'done' : i === idx ? (failed ? 'failed' : 'active') : 'todo';
        return (
          <li key={s.id} className={`ov-step ${state}`} title={s.label} aria-current={i === idx ? 'step' : undefined}>
            <span className="sr-only">
              {s.label}: {state}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function BuildingLayer() {
  const view = useStudio((s) => s.view);
  const overlay = useStudio((s) => s.overlay);
  const uploadProgress = useStudio((s) => s.uploadProgress);
  const [mountedAt] = useState(() => Date.now());

  const build = overlay === 'building' ? view?.project.build : undefined;
  const uploading = uploadProgress !== null;
  const failed = !uploading && build?.state === 'failed';
  const running = uploading || build?.state === 'running' || build?.state === 'none' || !build;
  const now = useNow(running);
  const stalled = !uploading && build?.state === 'none' && now - mountedAt > STALL_MS;

  const STAGES = view?.project.mode === 'auto' ? AUTO_STAGES : QUANT_STAGES;
  const stage = build?.stage ? STAGES.find((s) => s.id === build.stage) : undefined;
  const stageIdx = stage ? STAGES.indexOf(stage) : -1;
  let title: string;
  let detail: string | undefined;
  let progress: number | null = null;
  if (uploading) {
    title = uploadProgress >= 1 ? 'Upload complete, starting the build…' : 'Uploading the voiceover';
    detail = `${Math.round(uploadProgress * 100)}%`;
    progress = uploadProgress;
  } else if (failed) {
    title = stage ? `Build failed while ${stage.label.toLowerCase()}` : 'Build failed';
    detail = build?.detail;
  } else if (stalled) {
    title = 'The build has not started';
    detail = 'The server has not picked this build up. Retry it, or go back to your projects.';
  } else if (!build || build.state === 'none' || build.stage === 'queued' || !stage) {
    title = 'Starting the build…';
    detail = build?.detail;
  } else {
    title = stage.label;
    detail = build.detail;
    if (build.progress && build.progress.total > 0) progress = build.progress.done / build.progress.total;
  }

  const started = build?.startedAt ? Date.parse(build.startedAt) : NaN;
  const elapsed = Number.isFinite(started) ? fmtElapsed((failed && build?.finishedAt ? Date.parse(build.finishedAt) : now) - started) : null;
  const hasScenes = (view?.project.scenes.length ?? 0) > 0;
  const s = useStudio.getState;
  const retryRef = useRef<HTMLButtonElement>(null);
  const stopped = failed || stalled;
  // The way out appears without a mode change; hand it keyboard focus.
  useEffect(() => {
    if (stopped) retryRef.current?.focus();
  }, [stopped]);

  // A voiceover replacement shows its own dialog (Revoice), not the build card.
  if (build?.kind === 'revoice') return null;

  return (
    <div className={`ov-front${failed || stalled ? ' ov-front-stopped' : ''}`}>
      <div className="ov-hourglass">
        <Hourglass size={168} paused={failed || stalled} tone={failed ? 'muted' : 'accent'} label={failed ? 'Build stopped' : 'Building'} />
      </div>
      <div className="ov-front-panel" role="status" aria-live="polite" tabIndex={-1} data-autofocus>
        <div className="ov-front-title">{title}</div>
        {detail && <div className="ov-front-detail">{detail}</div>}
        {!failed && !stalled && <Progress value={progress} />}
        {!uploading && <Steps stages={STAGES} current={build?.stage} failed={failed} />}
        {!uploading && view && build?.sound && <SoundLine projectId={view.project.id} sound={build.sound} holding={!!build.sound.holdingBuild} />}
        <div className="ov-front-meta">
          {!uploading && stageIdx >= 0 && (
            <span>
              Step {stageIdx + 1} of {STAGES.length}
            </span>
          )}
          {!uploading && build?.progress && build.progress.total > 0 && !failed && !detail?.includes(`${build.progress.done}/${build.progress.total}`) && (
            <span>
              {build.progress.done}/{build.progress.total}
            </span>
          )}
          {elapsed && <span>{elapsed} elapsed</span>}
        </div>
        {failed && build?.error && <pre className="ov-front-error">{build.error}</pre>}
        {(failed || stalled) && (
          <div className="ov-front-actions">
            <button type="button" ref={retryRef} className="en-btn en-btn-primary" data-autofocus onClick={() => void s().retryBuild()}>
              Retry build
            </button>
            <button type="button" className="en-btn" onClick={() => void s().requestClose()}>
              Back to projects
            </button>
            {failed && hasScenes && (
              <button type="button" className="en-btn en-btn-ghost" onClick={() => s().setOverlay(null)} title="Open the editor with the scenes the build already wrote">
                Open anyway
              </button>
            )}
          </div>
        )}
        {running && !stalled && !uploading && (
          <div className="ov-front-hint">
            This takes a few minutes. The editor opens when the build is done.{' '}
            {/* Leaving does not stop the build; the project list shows it as building. */}
            <button type="button" className="en-link" onClick={() => void s().requestClose()} title="The build keeps running; reopen the project from the list any time">
              Back to projects
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
