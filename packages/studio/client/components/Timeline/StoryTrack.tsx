// The arrangement view of an auto project before its scenes are on the timeline (the treatment
// review, and the build after approval): one block per scene coloured by register, markers at
// every scene boundary showing how it is entered (fade through black at act starts; cut, match cut
// or camera handover inside an act), and the acts as labelled bands over the waveform. Scenes that
// are queued or being written show the hourglass.
import {useMemo, type MouseEvent} from 'react';
import {DEFAULT_STACK} from '../../../shared/stacks';
import type {ProjectView, ReviewView, SceneRuntime, Treatment, VoiceTimings} from '../../../shared/types';
import {REGISTER_LETTER, TRANSITION_LABEL, isReviewing, problemsOfScene, sceneIdOf, sceneKindLabel, sceneSpans, setPieceScenes, stackLabelOf, stackOf, worst} from '../../review';
import {useStudio} from '../../store';
import {SceneBusy} from '../Hourglass';
import {contextAnchor} from '../../menu/anchor';
import {PAD} from './draw';

export type StorySpan = {start: number; end: number};

/** Scene spans (s) on the timeline: the resolved slots when the server has them, else the beats. */
export const useStorySpans = (view: ProjectView | null, treatment: Treatment | null, timings: VoiceTimings | null): (StorySpan | null)[] =>
  useMemo(() => {
    if (!view || !treatment) return [];
    const n = treatment.scenes.length;
    const fps = view.project.fps;
    const byBeat = new Map(view.clips.filter((c) => c.frames > 0).map((c) => [c.beat, c]));
    if (byBeat.size === n) return treatment.scenes.map((_, i) => {
      const c = byBeat.get(i)!;
      return {start: c.from / fps, end: (c.from + c.frames) / fps};
    });
    return sceneSpans(timings, n, view.project.audio?.duration ?? 0);
  }, [view, treatment, timings]);

/** The story track replaces the scenes channel while no scene is placed yet (auto projects). */
export const showStoryTrack = (view: ProjectView | null, review: ReviewView | null) =>
  !!view && view.project.mode === 'auto' && !!review?.treatment && !view.clips.some((c) => c.sceneId);

const JOB_RUNTIME: Record<'pending' | 'writing', SceneRuntime> = {pending: {status: 'queued'}, writing: {status: 'editing'}};

export function StoryBlocks({view, review, spans, px}: {view: ProjectView; review: ReviewView; spans: (StorySpan | null)[]; px: number}) {
  const treatment = review.treatment!;
  const reviewSel = useStudio((s) => s.reviewSel);
  const selectedSceneId = useStudio((s) => s.selectedSceneId);
  const reviewing = isReviewing(view.project);
  const stars = useMemo(() => setPieceScenes(treatment), [treatment]);
  const jobs = useMemo(() => new Map((view.project.build.sceneJobs ?? []).map((j) => [j.sceneId, j.status])), [view.project.build.sceneJobs]);
  const library = useMemo(() => new Set(view.project.scenes.map((s) => s.id)), [view.project.scenes]);

  return (
    <>
      {treatment.scenes.map((row, i) => {
        const span = spans[i];
        if (!span) return null;
        const n = i + 1;
        const id = sceneIdOf(n);
        const left = PAD + span.start * px;
        const width = Math.max(2, (span.end - span.start) * px);
        const job = jobs.get(id);
        const written = library.has(id);
        const runtime = job === 'pending' || job === 'writing' ? JOB_RUNTIME[job] : written ? view.runtime[id] : undefined;
        const selected = reviewing ? reviewSel.kind === 'scene' && reviewSel.sceneId === id : selectedSceneId === id;
        const severity = reviewing ? worst(problemsOfScene(review, id)) : null;
        const pickable = reviewing || written;
        const onClick = () => {
          const s = useStudio.getState();
          if (reviewing) s.selectReview({kind: 'scene', sceneId: id});
          else if (written) s.selectScene(id);
        };
        const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
          e.preventDefault();
          const s = useStudio.getState();
          if (reviewing) s.openComment({kind: 'scene', sceneId: id, source: 'timeline', slot: i}, contextAnchor(e), {sceneId: id, title: row.title});
          else if (written) s.openComment({kind: 'scene', sceneId: id, source: 'timeline'}, contextAnchor(e));
        };
        const status = job === 'failed' ? 'failed' : job === 'done' || written ? 'written' : job ? job : null;
        return (
          <div
            key={id}
            className={`tl-story reg-${row.register} stack-${stackOf(row)}${selected ? ' selected' : ''}${pickable ? '' : ' unpicked'}${job === 'failed' ? ' has-error' : ''}`}
            style={{left, width}}
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-label={`Scene ${n}: ${row.title}, ${sceneKindLabel(row)}${status ? `, ${status}` : ''}`}
            title={`${id} · ${row.title} (${sceneKindLabel(row)}${stars.has(n) ? ', set piece' : ''})\n${row.idea}${status ? `\nScene code: ${status}` : ''}\n${reviewing ? 'Click to open the design · right-click to comment' : written ? 'Click to view · right-click to comment' : ''}`}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onClick();
              }
            }}
          >
            {width >= 30 && (
              <span className="tl-story-label">
                <span className="tl-story-title">
                  {stackOf(row) === DEFAULT_STACK ? (
                    <span className={`tl-story-reg rv-reg rv-reg-${row.register} small`}>{REGISTER_LETTER[row.register]}</span>
                  ) : (
                    <span className={`tl-story-reg rv-stack rv-stack-${stackOf(row)} small`}>{stackLabelOf(stackOf(row)).slice(0, 1)}</span>
                  )}
                  {width >= 70 ? row.title : n}
                  {stars.has(n) && <span className="tl-story-star rv-star" aria-hidden />}
                </span>
                {width >= 70 && <span className="tl-clip-sub">{n} · {(span.end - span.start).toFixed(1)}s</span>}
              </span>
            )}
            {severity && <span className={`rv-dot rv-dot-${severity} tl-story-dot`} />}
            <SceneBusy runtime={runtime} compact={width < 130} />
          </div>
        );
      })}
      {treatment.scenes.map((row, i) => {
        const span = spans[i];
        if (i === 0 || !span) return null;
        const t = row.transitionIn;
        return (
          <span
            key={`b${i}`}
            className={`tl-bnd tl-bnd-${t}`}
            style={{left: PAD + span.start * px}}
            title={`Into scene ${i + 1}: ${TRANSITION_LABEL[t]}`}
            aria-label={`Into scene ${i + 1}: ${TRANSITION_LABEL[t]}`}
            role="img"
          />
        );
      })}
    </>
  );
}

/** Acts as labelled bands over the waveform (pointer-transparent, so scrubbing still works). */
export function ActBands({treatment, spans, px}: {treatment: Treatment; spans: (StorySpan | null)[]; px: number}) {
  return (
    <>
      {treatment.acts.map((a, i) => {
        const first = spans[a.scenes[0] - 1];
        const last = spans[a.scenes[a.scenes.length - 1] - 1];
        if (!first || !last) return null;
        const left = PAD + first.start * px;
        const width = Math.max(2, (last.end - first.start) * px);
        return (
          <span key={a.id || i} className={`tl-act${i % 2 ? ' odd' : ''}`} style={{left, width}} title={`Act ${i + 1}: ${a.title}\n${a.purpose}`}>
            {width > 40 && (
              <span className="tl-act-label">
                {i + 1} · {a.title}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}

/** Legend for the story track (shown in the arrangement bar). */
export function StoryLegend() {
  return (
    <span className="tl-legend" aria-label="Legend">
      <span className="tl-legend-item">
        <i className="tl-legend-sw rv-reg rv-reg-graphic small">{REGISTER_LETTER.graphic}</i> Graphic
      </span>
      <span className="tl-legend-item">
        <i className="tl-legend-sw rv-reg rv-reg-mathematical small">{REGISTER_LETTER.mathematical}</i> Mathematical
      </span>
      <span className="tl-legend-item">
        <i className="tl-legend-bnd tl-bnd-fade" /> fade
      </span>
      <span className="tl-legend-item">
        <i className="tl-legend-bnd tl-bnd-cut" /> cut
      </span>
      <span className="tl-legend-item">
        <i className="tl-legend-bnd tl-bnd-match" /> match
      </span>
      <span className="tl-legend-item">
        <i className="tl-legend-bnd tl-bnd-camera" /> camera
      </span>
    </span>
  );
}
