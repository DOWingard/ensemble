// Small pieces shared by the review sidebar and cards: register and stack badges, set-piece star,
// problem list with jumps to scenes, and narration playback of one beat.
import {useCallback, useEffect, useRef, useState} from 'react';
import {DEFAULT_STACK, type StackId} from '../../../shared/stacks';
import type {Register, SceneId, StoryProblem} from '../../../shared/types';
import {clog} from '../../log';
import {REGISTER_LABEL, REGISTER_LETTER, problemScene, stackLabelOf, stackOf} from '../../review';
import {useStudio} from '../../store';
import {IconStop} from '../Chat/icons';
import {IconPlay} from '../Viewer/icons';

export function RegisterBadge({register, small}: {register: Register; small?: boolean}) {
  return (
    <span className={`rv-reg rv-reg-${register}${small ? ' small' : ''}`} title={`${REGISTER_LABEL[register]} register`} aria-label={`${REGISTER_LABEL[register]} register`}>
      {REGISTER_LETTER[register]}
    </span>
  );
}

/** The stack a scene is written against: the first letter of its label in a rounded square. */
export function StackBadge({stack, small}: {stack: StackId; small?: boolean}) {
  const label = stackLabelOf(stack);
  return (
    <span className={`rv-stack rv-stack-${stack}${small ? ' small' : ''}`} title={`${label} stack`} aria-label={`${label} stack`}>
      {label.slice(0, 1)}
    </span>
  );
}

/**
 * What kind of scene a row is, at a glance. A scene of the default stack shows its register (as it
 * always did), with its stack beside it where the channel has several stacks to tell apart; a
 * scene of another stack shows that stack, which says how it is staged.
 */
export function SceneKindBadge({row, stacks, small}: {row: {stack?: StackId; register: Register}; stacks: readonly StackId[]; small?: boolean}) {
  const stack = stackOf(row);
  if (stack !== DEFAULT_STACK) return <StackBadge stack={stack} small={small} />;
  return (
    <>
      {stacks.length > 1 && <StackBadge stack={stack} small={small} />}
      <RegisterBadge register={row.register} small={small} />
    </>
  );
}

export function StarMark() {
  return (
    <span className="rv-star" title="Set piece" aria-label="Set piece" role="img" />
  );
}

/** Problems as a list; with `jump`, each row selects the scene (or treatment) it is about. */
/** `jump`: every problem links to its card; `here`: only problems about another card link there. */
export function ProblemList({problems, jump, here, compact}: {problems: StoryProblem[]; jump?: boolean; here?: SceneId | 'treatment'; compact?: boolean}) {
  if (!problems.length) return null;
  const sorted = [...problems].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  return (
    <ul className={`rv-problems${compact ? ' compact' : ''}`} aria-label="Problems">
      {sorted.map((p, i) => {
        const scene = problemScene(p);
        const canJump = jump || (here !== undefined && (scene ?? 'treatment') !== here);
        const body = (
          <>
            <span className={`rv-sev rv-sev-${p.severity}`} aria-label={p.severity}>
              !
            </span>
            <span className="rv-prob-text">
              {canJump && <span className="rv-prob-where">{scene ?? 'treatment'}</span>}
              {p.message}
            </span>
          </>
        );
        return (
          <li key={i} className={`rv-problem rv-prob-${p.severity}`} title={`${p.file}: ${p.message}`}>
            {canJump ? (
              <button
                type="button"
                className="rv-prob-btn"
                onClick={() => {
                  clog('debug', 'review', 'jump to problem', {file: p.file, scene: scene ?? null});
                  useStudio.getState().selectReview(scene ? {kind: 'scene', sceneId: scene} : {kind: 'treatment'});
                }}
              >
                {body}
              </button>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ul>
  );
}

export type Listen = {playing: boolean; t: number; toggle: () => void};

/** Plays one beat of the voiceover (start..end seconds) and reports the playback time. */
export function useListen(span: {start: number; end: number} | null): Listen {
  const audioUrl = useStudio((s) => s.view?.audioUrl ?? null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const raf = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const key = span ? `${span.start}-${span.end}` : '';

  const stop = useCallback(() => {
    cancelAnimationFrame(raf.current);
    audio.current?.pause();
    setPlaying(false);
  }, []);

  // A new scene (or unmount) stops the previous beat.
  useEffect(() => stop, [key, stop]);
  useEffect(
    () => () => {
      audio.current?.pause();
      audio.current = null;
    },
    [],
  );

  const toggle = () => {
    if (playing) {
      stop();
      return;
    }
    if (!span || !audioUrl) return;
    const a = audio.current ?? (audio.current = new Audio(audioUrl));
    if (a.src !== new URL(audioUrl, location.href).href) a.src = audioUrl;
    const end = span.end;
    const tick = () => {
      setT(a.currentTime);
      if (a.currentTime >= end || a.paused) {
        stop();
        return;
      }
      raf.current = requestAnimationFrame(tick);
    };
    try {
      a.currentTime = span.start;
    } catch (e) {
      clog('warn', 'review', 'could not seek the narration audio', {start: span.start}, e);
    }
    a.play().then(
      () => {
        setPlaying(true);
        raf.current = requestAnimationFrame(tick);
      },
      (e) => {
        clog('warn', 'review', 'narration playback failed', {start: span.start, end: span.end}, e);
        useStudio.getState().pushToast('warn', 'The narration could not be played.');
        setPlaying(false);
      },
    );
  };
  return {playing, t, toggle};
}

export function ListenButton({listen, disabled}: {listen: Listen; disabled?: boolean}) {
  return (
    <button type="button" className="en-btn en-btn-sm" onClick={listen.toggle} disabled={disabled} aria-pressed={listen.playing} title="Play this scene's narration">
      {listen.playing ? <IconStop size={10} /> : <IconPlay size={10} />}
      {listen.playing ? 'Stop' : 'Listen'}
    </button>
  );
}
