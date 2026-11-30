// Compositions built from a project's scenes. Used by the browser Player (live preview with
// fades, audio and error isolation) and by the render bundle (remotion/Root.tsx).
import React from 'react';
import {AbsoluteFill, Audio, Sequence, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {C, FONT, S} from '@stack/style';
import {Frame} from '@stack/style/Frame';
import type {StackId, VoiceTimings} from '../shared/types';
import {SceneProvider} from './scene';

export type SceneEntry = {
  id: string;
  beat: number;
  /** No Frame around the scene: the header says frameless=true or the scene's stack is never
   * framed. Whoever builds the entry resolves it (sceneFramed in shared/stacks.ts), so this module
   * stays free of the stack registry. */
  frameless?: boolean;
  /** The stack the scene is written against. */
  stack?: StackId;
  /** undefined while the module is loading or when it failed to load (see `error`). */
  Component?: React.ComponentType;
  error?: string;
};

/** fadeIn/fadeOut: absent = true. Auto projects fade only at act boundaries and cut inside acts. */
export type ClipSpec = {sceneId: string | null; beat: number; from: number; frames: number; fadeIn?: boolean; fadeOut?: boolean};

/** Fade from black in, fade to black out (style.transitions.scene), never overlapping; either
 * side can be a hard cut instead, and is one when the style gives that fade no length. */
const FadeShell: React.FC<{frames: number; fadeIn?: boolean; fadeOut?: boolean; children: React.ReactNode}> = ({frames, fadeIn = true, fadeOut = true, children}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const tin = Math.round(S.transitions.scene.fadeIn * fps);
  const tout = Math.round(S.transitions.scene.fadeOut * fps);
  const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;
  const black =
    frames > tin + tout
      ? Math.max(fadeIn && tin > 0 ? interpolate(frame, [0, tin], [1, 0], clamp) : 0, fadeOut && tout > 0 ? interpolate(frame, [frames - tout, frames], [0, 1], clamp) : 0)
      : 0;
  return (
    <AbsoluteFill>
      {children}
      <AbsoluteFill style={{backgroundColor: '#000', opacity: black, pointerEvents: 'none'}} />
    </AbsoluteFill>
  );
};

/** Shown in the preview instead of a scene that is missing, loading or broken. */
export const SceneCard: React.FC<{title: string; detail?: string; tone?: 'muted' | 'error'}> = ({title, detail, tone = 'muted'}) => (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas, alignItems: 'center', justifyContent: 'center', gap: 24, padding: 160}}>
    <div style={{fontFamily: FONT.label, fontSize: 40, color: tone === 'error' ? S.color.families.orange.primary : C.textSecondary}}>{title}</div>
    {detail && (
      <pre style={{fontFamily: 'monospace', fontSize: 24, color: C.textSecondary, whiteSpace: 'pre-wrap', maxWidth: 1500, margin: 0}}>{detail}</pre>
    )}
  </AbsoluteFill>
);

type BoundaryProps = {sceneId: string; onError?: (sceneId: string, error: Error) => void; children: React.ReactNode};
/** Isolates a broken scene in the preview so the rest of the video keeps playing. */
export class SceneErrorBoundary extends React.Component<BoundaryProps, {error: Error | null}> {
  state = {error: null as Error | null};
  static getDerivedStateFromError(error: Error) {
    return {error};
  }
  componentDidCatch(error: Error) {
    this.props.onError?.(this.props.sceneId, error);
  }
  componentDidUpdate(prev: BoundaryProps) {
    // A hot-reloaded component gets a fresh chance.
    if (prev.children !== this.props.children && this.state.error) this.setState({error: null});
  }
  render() {
    if (this.state.error) return <SceneCard tone="error" title={`Scene ${this.props.sceneId} failed`} detail={String(this.state.error.message ?? this.state.error)} />;
    return this.props.children;
  }
}

type SlotProps = {
  entry: SceneEntry | undefined;
  sceneId: string | null;
  beat: number;
  frames: number;
  timings: VoiceTimings;
  fades: boolean;
  fadeIn?: boolean;
  fadeOut?: boolean;
  catchErrors: boolean;
  onSceneError?: (sceneId: string, error: Error) => void;
};

/** One scene inside a Sequence: optional fade shell, canvas Frame, timing context. */
export const SceneSlot: React.FC<SlotProps> = ({entry, sceneId, beat, frames, timings, fades, fadeIn = true, fadeOut = true, catchErrors, onSceneError}) => {
  const {fps} = useVideoConfig();
  let body: React.ReactNode;
  if (!sceneId) body = <SceneCard title={`Beat ${beat + 1}: no scene placed`} />;
  else if (!entry) body = <SceneCard title={`Scene ${sceneId} is not in the library`} />;
  else if (entry.error) body = <SceneCard tone="error" title={`Scene ${sceneId} failed to load`} detail={entry.error} />;
  else if (!entry.Component) body = <SceneCard title={`Loading ${sceneId}…`} />;
  else {
    const Comp = entry.Component;
    const scene = (
      <SceneProvider id={entry.id} beat={entry.beat} fps={fps} timings={timings}>
        {entry.frameless ? <Comp /> : <Frame><Comp /></Frame>}
      </SceneProvider>
    );
    body = catchErrors ? (
      <SceneErrorBoundary sceneId={entry.id} onError={onSceneError}>
        {scene}
      </SceneErrorBoundary>
    ) : (
      scene
    );
  }
  return fades && (fadeIn || fadeOut) ? (
    <FadeShell frames={frames} fadeIn={fadeIn} fadeOut={fadeOut}>
      {body}
    </FadeShell>
  ) : (
    <AbsoluteFill>{body}</AbsoluteFill>
  );
};

export type ProjectVideoProps = {
  clips: ClipSpec[];
  scenes: Record<string, SceneEntry>;
  timings: VoiceTimings;
  audioSrc?: string | null;
  fades?: boolean;
  catchErrors?: boolean;
  onSceneError?: (sceneId: string, error: Error) => void;
};

/** The whole video: placed scenes back to back with the voiceover. */
export const ProjectVideo: React.FC<ProjectVideoProps> = ({clips, scenes, timings, audioSrc, fades = true, catchErrors = false, onSceneError}) => (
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
    {audioSrc ? <Audio src={audioSrc} /> : null}
  </AbsoluteFill>
);

export type SceneClipProps = {entry: SceneEntry; frames: number; timings: VoiceTimings};

/** A single scene as an editing clip: no fades (the editor adds transitions), no audio. The
 * composition may run past `frames`; those frames are a tail handle for trimming. */
export const SceneClip: React.FC<SceneClipProps> = ({entry, frames, timings}) => (
  <SceneSlot entry={entry} sceneId={entry.id} beat={entry.beat} frames={frames} timings={timings} fades={false} catchErrors={false} />
);
