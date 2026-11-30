// A new voiceover replacing the open project's, as the page shows it. One dialog with four faces,
// chosen by the store (revoiceFace): the analysis (stage list, Cancel), the question when words
// changed (one row per changed scene with its old and new words, each with a rebuild box), the
// failure after the swap (Retry, Keep, Discard), and the question before the project is left
// while the replacement runs. While the changed scenes are rebuilt the editor is usable and a
// status pill shows the stage; its menu stops the replacement and returns to the last save.
//
// Importing this module registers the dialog, the pill and the application's beforeRevoice hook.
import {useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode} from 'react';
import {formatRange} from '../../../shared/estimate';
import {REVOICE_STAGES, type RevoiceBeat, type RevoiceStage, type RevoiceView} from '../../../shared/revoice';
import type {BuildState} from '../../../shared/types';
import {registerHostHook} from '../../host';
import {clog} from '../../log';
import {openContextMenu} from '../../menu/state';
import {useStudio} from '../../store';
import {REVOICE_DIALOG, revoiceFace, wordDiff} from '../../store/revoice';
import {registerStatusChip} from '../../topbar';
import {registerOverlay} from './registry';
import './Revoice.css';

declare module '../../host' {
  interface HostHooks {
    /** Before the application sends a new voiceover to project `id`: 'ok' once its unsaved work
     * is settled, 'cancel' when the creator cancelled, 'not-ready' when it did not open here. */
    beforeRevoice(id: string): Promise<'ok' | 'cancel' | 'not-ready'>;
  }
}

const ANALYSIS: readonly RevoiceStage[] = ['prepare', 'transcribe', 'diff', 'align'];
/** Changed scenes listed in the question; the rest are counted. */
const MAX_ROWS = 12;

const stageLabel = (stage: RevoiceStage | string | undefined) => REVOICE_STAGES.find((x) => x.id === stage)?.label ?? 'Replacing the voiceover';
const scenes = (n: number) => `${n} scene${n === 1 ? '' : 's'}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A button that runs `act` once at a time; the dialog shows what it threw. */
function useAct(): [busy: string | null, error: string | null, run: (id: string, act: () => Promise<unknown>) => void] {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const run = (id: string, act: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    setError(null);
    act().then(
      // The dialog changes face (or closes) when the server's record moves on; until then the
      // buttons stay disabled so an answer is not sent twice.
      () => undefined,
      (e: unknown) => {
        clog('warn', 'revoice', 'a voiceover replacement action failed; shown in its dialog', {action: id}, e);
        if (!alive.current) return;
        setError(message(e));
        setBusy(null);
      },
    );
  };
  return [busy, error, run];
}

function Card({children, onKeyDown}: {children: ReactNode; onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void}) {
  return (
    <div className="ov-stage">
      <div id="ov-revoice" className="ov-card rv-card" role="dialog" aria-modal="true" aria-labelledby="rv-title" onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>
  );
}

/** Escape handled here: the overlay layer would otherwise close the dialog. */
const escape = (on: (() => void) | null) => (e: KeyboardEvent<HTMLDivElement>) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  on?.();
};

const ErrorLine = ({error}: {error: string | null}) =>
  error ? (
    <div className="ov-form-error" role="alert">
      {error}
    </div>
  ) : null;

// ---------------------------------------------------------------- analysis

function Analysis({rv, build}: {rv: RevoiceView | null; build: BuildState}) {
  const [busy, error, run] = useAct();
  const stage = (rv?.stage ?? build.stage) as RevoiceStage | undefined;
  const at = stage ? ANALYSIS.indexOf(stage) : -1;
  const progress = stage === 'transcribe' && build.progress && build.progress.total > 0 ? build.progress.done / build.progress.total : null;
  return (
    <Card onKeyDown={escape(null)}>
      <header className="ov-head">
        <div className="ov-head-text">
          <h1 id="rv-title">Replacing the voiceover</h1>
          <p>Nothing in the project has changed yet.</p>
        </div>
      </header>
      <ol className="rv-stages" aria-label="Stages">
        {ANALYSIS.map((id, i) => {
          const state = at < 0 ? 'todo' : i < at ? 'done' : i === at ? 'active' : 'todo';
          return (
            <li key={id} id={`rv-stage-${id}`} className={`rv-stage ${state}`} aria-current={state === 'active' ? 'step' : undefined}>
              <span className="rv-stage-label">{stageLabel(id)}</span>
              {id === 'transcribe' && state === 'active' && (
                <div className={`ov-progress${progress === null ? ' indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress === null ? undefined : Math.round(progress * 100)}>
                  <div className="ov-progress-fill" style={progress === null ? undefined : {width: `${Math.max(2, Math.min(100, progress * 100))}%`}} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <ErrorLine error={error} />
      <div className="ov-actions">
        <button type="button" id="rv-cancel" className="en-btn en-btn-lg" data-autofocus disabled={busy !== null} onClick={() => run('cancel', () => useStudio.getState().cancelRevoice())}>
          {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
        </button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the question

function Words({before, after}: {before: string; after: string}) {
  const parts = wordDiff(before, after);
  return (
    <div className="rv-words">
      <p className="rv-old">
        <span className="rv-tag">Before</span>
        {parts.filter((w) => w.op !== 'ins').map((w, i) => (w.op === 'del' ? <del key={i}>{w.text}</del> : <span key={i}>{w.text}</span>))}
      </p>
      <p className="rv-new">
        <span className="rv-tag">Now</span>
        {parts.filter((w) => w.op !== 'del').map((w, i) => (w.op === 'ins' ? <ins key={i}>{w.text}</ins> : <span key={i}>{w.text}</span>))}
      </p>
    </div>
  );
}

/** Every counted difference of the beat may be a mishearing. */
const unsure = (b: RevoiceBeat) => {
  const counted = b.edits.filter((e) => e.weight > 0);
  return counted.length > 0 && counted.every((e) => e.unsure);
};

function Ask({rv}: {rv: RevoiceView}) {
  const [busy, error, run] = useAct();
  const ask = rv.ask;
  const changed = rv.beats.filter((b) => b.verdict === 'changed');
  const [picked, setPicked] = useState<Set<number>>(() => new Set(changed.map((b) => b.beat)));
  if (!ask) return null;
  const structure = ask.kind === 'structure';
  const k = changed.length;
  const n = picked.size;
  const s = useStudio.getState;
  const answer = (choice: 'scoped' | 'new-project' | 'cancel') =>
    run(choice, () => s().answerRevoice(choice, choice === 'scoped' && n < k ? changed.filter((b) => picked.has(b.beat)).map((b) => b.beat) : undefined));
  const toggle = (beat: number) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(beat)) next.delete(beat);
      else next.add(beat);
      return next;
    });
  const est = ask.estimate;
  const scene = ask.scene ?? 0;
  const passage = (ask.passage ?? '').split(/\s+/).filter(Boolean);
  const lead =
    ask.kind === 'many'
      ? 'More than half of the scenes changed. A new project builds the whole video again from this voiceover and leaves this project as it is.'
      : ask.kind === 'inserted'
        ? `The new voiceover has a new passage near scene ${scene} (“${passage.slice(0, 8).join(' ')}${passage.length > 8 ? '…' : ''}”). It can be folded into scene ${scene}, or a new project can build the whole video again.`
        : structure
          ? ask.reason === 'align'
            ? `The narration could not be lined up with the new voiceover${typeof ask.matchRate === 'number' ? ` (${Math.round(ask.matchRate * 100)}% of its words were found)` : ''}. This needs a full rebuild, which is made as a new project; this project stays as it is.`
            : `Scene ${scene} has no words left in the new voiceover. Scenes are tied one to one to narration beats, so this needs a full rebuild, which is made as a new project; this project stays as it is.`
          : null;
  const scopedLabel = n === 0 ? 'Keep the scenes as they are' : `Rebuild ${scenes(n)}`;
  const disabled = busy !== null;
  return (
    <Card onKeyDown={escape(disabled ? null : () => answer('cancel'))}>
      <header className="ov-head">
        <div className="ov-head-text">
          <h1 id="rv-title">{structure ? 'The new voiceover needs a full rebuild' : `The words changed in ${k} of ${scenes(rv.total)}`}</h1>
          {lead && <p>{lead}</p>}
        </div>
      </header>
      {k > 0 && (
        <ul className="rv-rows" aria-label="Changed scenes">
          {changed.slice(0, MAX_ROWS).map((b) => (
            <li key={b.beat} className={`rv-row${!structure && !picked.has(b.beat) ? ' rv-kept' : ''}`}>
              <div className="rv-row-head">
                <span className="rv-row-title">
                  Scene {b.beat + 1} · {b.title}
                </span>
                {unsure(b) && <span className="rv-unsure" title="Whisper was not sure of the words that differ; they may have been misheard.">May be misheard</span>}
                {!structure && (
                  <label className="rv-pick">
                    <input type="checkbox" checked={picked.has(b.beat)} disabled={disabled} onChange={() => toggle(b.beat)} />
                    Rebuild
                  </label>
                )}
              </div>
              <Words before={b.before} after={b.after} />
            </li>
          ))}
          {k > MAX_ROWS && <li className="rv-more">and {k - MAX_ROWS} more</li>}
        </ul>
      )}
      <div className="rv-notes">
        {!structure && n < k && <p>{k - n === 1 ? 'The unticked scene keeps its picture and is only re-timed to its new words.' : 'Unticked scenes keep their pictures and are only re-timed to their new words.'}</p>}
        {rv.retimed > 0 && <p>{rv.retimed === 1 ? '1 more scene only re-renders to the new timing.' : `${rv.retimed} more scenes only re-render to the new timing.`}</p>}
        {!structure && est && n > 0 && (
          <p className="ov-estimate">
            Estimated agent cost: <strong>{n < k ? `at most ${formatRange(est.low, est.high)}` : formatRange(est.low, est.high)}</strong>
          </p>
        )}
      </div>
      <ErrorLine error={error} />
      <div className="ov-actions">
        <button type="button" id="rv-cancel" className="en-btn en-btn-lg" disabled={disabled} onClick={() => answer('cancel')}>
          {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
        </button>
        {(structure || ask.kind === 'many' || ask.kind === 'inserted') && (
          <button type="button" id="rv-new" className={`en-btn en-btn-lg${structure ? ' en-btn-primary' : ''}`} data-autofocus={structure || undefined} disabled={disabled} onClick={() => answer('new-project')}>
            {busy === 'new-project' ? 'Making the project…' : 'Build a new project'}
          </button>
        )}
        {!structure && (
          <button type="button" id="rv-scoped" className="en-btn en-btn-lg en-btn-primary" data-autofocus disabled={disabled} onClick={() => answer('scoped')}>
            {busy === 'scoped' ? 'Starting…' : scopedLabel}
          </button>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- failure after the swap

function Failed({rv}: {rv: RevoiceView}) {
  const [busy, error, run] = useAct();
  const s = useStudio.getState;
  const disabled = busy !== null;
  return (
    <Card onKeyDown={escape(null)}>
      <header className="ov-head">
        <div className="ov-head-text">
          <h1 id="rv-title">The voiceover was replaced, but rebuilding the scenes stopped</h1>
          {rv.error && <p className="rv-error">{rv.error}</p>}
          <p>Retry runs the unfinished steps again. Keep as it is leaves the new voiceover with the scenes made so far. Discard changes returns to the last save and the previous voiceover.</p>
        </div>
      </header>
      <ErrorLine error={error} />
      <div className="ov-actions">
        <button type="button" id="rv-discard" className="en-btn en-btn-lg en-btn-danger" disabled={disabled} onClick={() => run('discard', () => s().discardRevoice())}>
          {busy === 'discard' ? 'Discarding…' : 'Discard changes'}
        </button>
        <button type="button" id="rv-dismiss" className="en-btn en-btn-lg" disabled={disabled} onClick={() => run('dismiss', () => s().dismissRevoice())}>
          Keep as it is
        </button>
        <button type="button" id="rv-retry" className="en-btn en-btn-lg en-btn-primary" data-autofocus disabled={disabled} onClick={() => run('retry', () => s().retryRevoice())}>
          {busy === 'retry' ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- leaving while it runs

function Leave({name, leaving}: {name: string; leaving: boolean}) {
  const s = useStudio.getState;
  return (
    <Card onKeyDown={escape(leaving ? null : () => void s().answerRevoiceLeave(false))}>
      <header className="ov-head">
        <div className="ov-head-text">
          <h1 id="rv-title">A voiceover replacement is running</h1>
          <p>Leaving now cancels it and returns “{name}” to its last save.</p>
        </div>
      </header>
      <div className="ov-actions">
        <button type="button" id="rv-stay" className="en-btn en-btn-lg" data-autofocus disabled={leaving} onClick={() => void s().answerRevoiceLeave(false)}>
          Stay
        </button>
        <button type="button" id="rv-leave" className="en-btn en-btn-lg en-btn-danger" disabled={leaving} onClick={() => void s().answerRevoiceLeave(true)}>
          {leaving ? 'Cancelling…' : 'Cancel it and leave'}
        </button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the dialog and the pill

export function Revoice() {
  const face = useStudio(revoiceFace);
  const rv = useStudio((s) => s.view?.revoice ?? null);
  const build = useStudio((s) => s.view?.project.build);
  const name = useStudio((s) => s.view?.project.name ?? '');
  const leave = useStudio((s) => s.revoiceLeave);
  // The store closes the dialog when no face is left; nothing is drawn meanwhile.
  if (!face || !build) return null;
  if (face === 'leave') return <Leave name={name} leaving={!!leave?.leaving} />;
  if (face === 'analysis') return <Analysis rv={rv} build={build} />;
  // A new question (another job) starts with every row ticked again.
  if (face === 'ask' && rv) return <Ask key={rv.id} rv={rv} />;
  if (face === 'failed' && rv) return <Failed key={rv.id} rv={rv} />;
  return null;
}

/** The stage of the scene rebuild, in the top bar; its menu stops it. */
export function RevoicePill() {
  const rv = useStudio((s) => s.view?.revoice ?? null);
  const build = useStudio((s) => s.view?.project.build);
  if (!rv || (rv.phase !== 'swapped' && rv.phase !== 'agents')) return null;
  const own = build?.state === 'running' && build.kind === 'revoice';
  const label = stageLabel(own && build.stage ? build.stage : rv.stage);
  const detail = own && build.detail && build.detail !== label ? build.detail : null;
  const p = own && build.progress && build.progress.total > 0 ? build.progress : null;
  const open = (e: MouseEvent<HTMLButtonElement>) => openContextMenu(e, 'revoice-pill', {});
  return (
    <button type="button" id="rv-pill" className="en-tag en-tag-accent en-agent build-pill rv-pill" aria-haspopup="menu" title={[label, detail, p ? `${p.done}/${p.total}` : null, 'Click to stop and return to the last save.'].filter(Boolean).join(' · ')} onClick={open} onContextMenu={open}>
      <span className="build-pill-text">{detail ?? label}</span>
      {p && (
        <span className="build-pill-bar" aria-hidden>
          <span style={{width: `${Math.round((p.done / p.total) * 100)}%`}} />
        </span>
      )}
    </button>
  );
}

registerOverlay(REVOICE_DIALOG, Revoice);
registerStatusChip(RevoicePill, {id: 'revoice', order: 200});
registerHostHook('beforeRevoice', (id) => useStudio.getState().prepareForRevoice(id));
