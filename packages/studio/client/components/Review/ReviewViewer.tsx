// The viewer area during the treatment review: the treatment card or the selected scene's design
// card, scrolled independently of the rest of the layout.
import {useEffect, useRef} from 'react';
import {sceneNumOf} from '../../review';
import {useStudio} from '../../store';
import {DesignCard} from './DesignCard';
import {ProblemList} from './parts';
import {TreatmentCard} from './TreatmentCard';
import './Review.css';

export function ReviewViewer() {
  const review = useStudio((s) => s.review);
  const sel = useStudio((s) => s.reviewSel);
  const timings = useStudio((s) => s.timings);
  const scrollRef = useRef<HTMLDivElement>(null);
  const selKey = sel.kind === 'scene' ? sel.sceneId : 'treatment';

  // A new card starts at its top; live updates of the same card keep the scroll position.
  useEffect(() => {
    scrollRef.current?.scrollTo({top: 0});
  }, [selKey]);

  const treatment = review?.treatment ?? null;
  const n = sel.kind === 'scene' ? sceneNumOf(sel.sceneId) : null;
  let body;
  if (!review) body = <div className="viewer-empty"><div className="ve-title">Loading the treatment…</div></div>;
  else if (!treatment) {
    body = (
      <div className="rv-card">
        <header className="rv-card-head">
          <div className="rv-card-title-row">
            <h2>The treatment cannot be shown</h2>
          </div>
        </header>
        <p className="rv-missing">treatment.json is missing or invalid. Ask the director in the chat to fix it; this view updates as soon as it is valid.</p>
        <ProblemList problems={review.problems} />
      </div>
    );
  } else if (sel.kind === 'scene' && n !== null && n >= 1 && n <= treatment.scenes.length) {
    body = <DesignCard key={sel.sceneId} sceneId={sel.sceneId} scene={n} treatment={treatment} design={review.designs[sel.sceneId] ?? null} timings={timings} />;
  } else body = <TreatmentCard treatment={treatment} />;

  return (
    <div className="panel area-viewer viewer rv-viewer">
      <div className="viewer-head">
        <span className="en-tag en-tag-accent">Review</span>
        <span className="vh-title">{sel.kind === 'scene' ? `Design · ${sel.sceneId}` : 'Treatment'}</span>
        <span className="vh-spacer" />
        <span className="vh-hint vh-dim">Click a field to edit · right-click a scene to comment</span>
      </div>
      <div className="rv-scroll" ref={scrollRef}>
        {body}
      </div>
    </div>
  );
}
