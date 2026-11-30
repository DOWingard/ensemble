// Scene runtime: what a scene file sees. Shared by the live preview (browser, Vite) and the
// render bundle (webpack), so a scene looks identical in both.
//
// A scene is timed to one narration beat. useScene().cue("phrase") returns the scene-local frame
// at which that phrase is spoken, so animations land on the words that motivate them.
import React, {createContext, useContext, useMemo} from 'react';
import {voiceTimeline, type VoiceTimings} from '@stack/lib/voice';

type Timeline = ReturnType<typeof voiceTimeline>;
const timelines = new WeakMap<object, Map<number, Timeline>>();
/** voiceTimeline is pure; memoise per timings object and fps. */
export const timelineFor = (timings: VoiceTimings, fps: number): Timeline => {
  let byFps = timelines.get(timings);
  if (!byFps) timelines.set(timings, (byFps = new Map()));
  let t = byFps.get(fps);
  if (!t) byFps.set(fps, (t = voiceTimeline(timings, fps)));
  return t;
};

type SceneCtx = {id: string; beat: number; fps: number; timings: VoiceTimings};
const Ctx = createContext<SceneCtx | null>(null);

export const SceneProvider: React.FC<SceneCtx & {children: React.ReactNode}> = ({children, ...value}) => {
  const memo = useMemo(() => value, [value.id, value.beat, value.fps, value.timings]); // eslint-disable-line react-hooks/exhaustive-deps
  return <Ctx.Provider value={memo}>{children}</Ctx.Provider>;
};

export type CueOpts = {end?: boolean; nth?: number; offset?: number};
export type SceneWord = {text: string; word: string; frame: number; endFrame: number};

export const useScene = () => {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useScene() must be called inside a scene rendered by the studio runtime');
  const {id, beat, fps, timings} = ctx;
  return useMemo(() => {
    const T = timelineFor(timings, fps);
    const slot = T.grid.beats[beat];
    if (!slot) throw new Error(`scene ${id}: beat ${beat} does not exist (timings have ${T.scenes.length} beats)`);
    // Everything but `start` and `at` is counted from the scene's own first frame: a scene that
    // takes only those keeps its picture when scenes before it change length.
    const words: SceneWord[] = slot.words.map((w) => ({text: w.text, word: w.word, frame: w.frame, endFrame: w.endFrame}));
    return {
      id,
      beat,
      fps,
      /** Scene length in frames (cut to cut). */
      frames: slot.frames,
      /** Scene start on the project timeline, seconds. */
      start: slot.from / fps,
      /** The narration spoken during this scene. */
      text: timings.beats[beat]?.text ?? '',
      words,
      /** Scene-local frame where `phrase` (words of this beat) is spoken; throws if absent. */
      cue: (phrase: string, opts?: CueOpts) => T.cue(beat, phrase, opts),
      /** Absolute project time (s) of `phrase`. */
      at: (phrase: string, opts?: {end?: boolean; nth?: number}) => T.at(beat, phrase, opts),
    };
  }, [id, beat, fps, timings]);
};
