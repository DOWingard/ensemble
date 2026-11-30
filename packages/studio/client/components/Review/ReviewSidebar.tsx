// Scene list during the treatment review: the treatment card, the open problems (each jumps to its
// scene), then acts → scenes with register badge, set-piece star and problem marker. Click selects
// the card; right-click comments on the scene's design (the comment goes to the director).
import {useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent} from 'react';
import type {SceneId, Treatment, VoiceTimings} from '../../../shared/types';
import {fmtTime} from '../../refs';
import {beatTime, countErrors, plural, problemsOfScene, sceneIdOf, setPieceScenes, stacksOfProject, worst} from '../../review';
import {useStudio} from '../../store';
import {contextAnchor} from '../../menu/anchor';
import {ProblemList, SceneKindBadge, StarMark} from './parts';
import './Review.css';

function SceneRow({n, treatment, timings, selected, severity}: {n: number; treatment: Treatment; timings: VoiceTimings | null; selected: boolean; severity: 'error' | 'warning' | null}) {
  const sceneId: SceneId = sceneIdOf(n);
  const row = treatment.scenes[n - 1];
  const stacks = stacksOfProject(useStudio((s) => s.view?.channel), treatment);
  const ref = useRef<HTMLDivElement>(null);
  const time = beatTime(timings, n);
  const star = useMemo(() => setPieceScenes(treatment).has(n), [treatment, n]);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({block: 'nearest'});
  }, [selected]);
  const select = () => useStudio.getState().selectReview({kind: 'scene', sceneId});
  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    useStudio.getState().openComment({kind: 'scene', sceneId, source: 'sidebar'}, contextAnchor(e), {sceneId, title: row?.title ?? sceneId});
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      select();
    }
  };
  return (
    <div
      ref={ref}
      className={`rv-side-item${selected ? ' selected' : ''}`}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onClick={select}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      title={`${sceneId} · ${row?.title ?? ''}\n${row?.idea ?? ''}\nClick to open the design · right-click to comment`}
    >
      <span className="rv-side-num">{n}</span>
      {row && <SceneKindBadge row={row} stacks={stacks} small />}
      <span className="rv-side-meta">
        <span className="rv-side-title">
          {row?.title || sceneId}
          {star && <StarMark />}
        </span>
        <span className="side-sub">
          {sceneId}
          {time && <> · {fmtTime(time.start)}</>}
        </span>
      </span>
      {severity && <span className={`rv-dot rv-dot-${severity}`} title={severity === 'error' ? 'This design has errors' : 'This design has warnings'} />}
    </div>
  );
}

export function ReviewSidebar() {
  const review = useStudio((s) => s.review);
  const sel = useStudio((s) => s.reviewSel);
  const timings = useStudio((s) => s.timings);
  const [showProblems, setShowProblems] = useState(true);
  const treatment = review?.treatment ?? null;
  const errors = countErrors(review);
  const warnings = (review?.problems.length ?? 0) - errors;

  return (
    <aside className="panel area-side sidebar rv-sidebar" aria-label="Treatment review">
      <div className="side-head">
        <span className="side-head-title">Review</span>
        {treatment && <span className="side-count">{treatment.scenes.length}</span>}
      </div>
      <div className="side-scroll">
        {!review && <p className="side-empty">Loading the treatment…</p>}
        {review && (
          <div
            className={`rv-side-item rv-side-treatment${sel.kind === 'treatment' ? ' selected' : ''}`}
            role="option"
            aria-selected={sel.kind === 'treatment'}
            tabIndex={0}
            onClick={() => useStudio.getState().selectReview({kind: 'treatment'})}
            onKeyDown={(e) => e.key === 'Enter' && useStudio.getState().selectReview({kind: 'treatment'})}
          >
            <span className="rv-side-icon" aria-hidden>
              ¶
            </span>
            <span className="rv-side-meta">
              <span className="rv-side-title">Treatment</span>
              <span className="side-sub">{treatment ? treatment.title : 'missing or invalid'}</span>
            </span>
          </div>
        )}

        {review && review.problems.length > 0 && (
          <section className="side-group rv-side-problems" aria-label="Problems">
            <h3 className="side-group-title">
              <button type="button" className="rv-collapse" aria-expanded={showProblems} onClick={() => setShowProblems((v) => !v)}>
                <span className="rv-fold" aria-hidden />
                Problems
              </button>
              {errors > 0 && <span className="rv-count rv-count-error">{errors}</span>}
              {warnings > 0 && <span className="rv-count rv-count-warning">{warnings}</span>}
            </h3>
            {showProblems && <ProblemList problems={review.problems} jump compact />}
          </section>
        )}

        {treatment &&
          treatment.acts.map((a, i) => (
            <section key={a.id || i} className="side-group" aria-label={`Act ${i + 1}`}>
              <h3 className="side-group-title" title={a.purpose}>
                <span className="rv-act-label">
                  Act {i + 1} · {a.title}
                </span>
                <span className="side-count">{a.scenes.length}</span>
              </h3>
              <div className="side-list" role="listbox" aria-label={`Act ${i + 1} scenes`}>
                {a.scenes.map((n) => {
                  const id = sceneIdOf(n);
                  return (
                    <SceneRow
                      key={n}
                      n={n}
                      treatment={treatment}
                      timings={timings}
                      selected={sel.kind === 'scene' && sel.sceneId === id}
                      severity={worst(problemsOfScene(review!, id))}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        {review && !treatment && <p className="side-empty">{plural(review.problems.length, 'problem')} in treatment.json. The director can fix them from the chat.</p>}
      </div>
    </aside>
  );
}
