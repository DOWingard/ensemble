// The composition the Viewer's Player shows: the project video, or a single library scene with the
// voiceover offset to that scene's beat. One component for both, so switching between them only
// changes props and the Player instance (and its imperative API) survives.
//
// It always runs the live scene code. While paused that is what the viewer shows (hit testing for
// comments reads this React tree); during playback the media engine plays rendered clips and the
// Player is only seeked frame by frame under spans that have no usable render. The Player plays by
// itself only when the engine is unavailable; it then plays the project mix as the export renders
// it (every channel, effects and ducking included), or the bare voiceover until that mix is ready.
import React from 'react';
import {AbsoluteFill, Audio, Sequence} from 'remotion';
import {S} from '@stack/style';
import {SceneSlot, type ClipSpec, type SceneEntry} from '../../../runtime/composition';
import type {VoiceTimings} from '../../../shared/types';
import {registerInternalComponent} from '../../hittest';

export type ViewerVideoProps = {
  clips: ClipSpec[];
  scenes: Record<string, SceneEntry>;
  timings: VoiceTimings;
  audioSrc: string | null;
  /** Voiceover frame that plays at composition frame 0 (the beat start for a single scene). */
  audioFrom: number;
  fades: boolean;
  catchErrors: boolean;
  onSceneError?: (sceneId: string, error: Error) => void;
  /** The rendered project mix, on the voiceover's timeline; played instead of the voiceover when set. */
  mixSrc?: string | null;
};

export const ViewerVideo: React.FC<ViewerVideoProps> = ({clips, scenes, timings, audioSrc, audioFrom, fades, catchErrors, onSceneError, mixSrc}) => {
  const from = audioFrom > 0 ? Math.round(audioFrom) : undefined;
  const sound = mixSrc ?? audioSrc;
  return (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
    {clips.map((c, i) => (
      <Sequence key={`${i}-${c.sceneId}`} from={c.from} durationInFrames={c.frames} name={c.sceneId ?? `beat ${c.beat + 1}`}>
        <SceneSlot
          entry={c.sceneId ? scenes[c.sceneId] : undefined}
          sceneId={c.sceneId}
          beat={c.beat}
          frames={c.frames}
          timings={timings}
          fades={fades}
          fadeIn={c.fadeIn}
          fadeOut={c.fadeOut}
          catchErrors={catchErrors}
          onSceneError={onSceneError}
        />
      </Sequence>
    ))}
    {sound ? <Audio src={sound} trimBefore={from} /> : null}
  </AbsoluteFill>
  );
};

registerInternalComponent(ViewerVideo, 'ViewerVideo');
