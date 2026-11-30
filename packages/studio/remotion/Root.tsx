// Remotion root for render bundles. The server generates an entry per bundle that imports only the
// scenes it needs and calls registerRoot(makeRoot({timings, scenes})). Compositions:
//   scene-<id>  one scene as an editing clip: no fades, no audio, beat length + tail handle
//   full        the whole video (placed scenes with fade-through-black and the voiceover)
//   shots       single frames of scenes, one per frame of the composition (stills, seams, sheets)
// Format (fps, size) comes from inputProps so it follows the project, defaulting to the channel
// style's landscape format.
import React from 'react';
import {Composition, Freeze, Sequence, staticFile, useCurrentFrame, useVideoConfig, type CalculateMetadataFunction} from 'remotion';
import style from 'channel-style';
import type {StackId, VoiceTimings} from '../shared/types';
import {ProjectVideo, SceneClip, type ClipSpec, type SceneEntry} from '../runtime/composition';
import {timelineFor} from '../runtime/scene';

/** `frameless`: the runtime draws no Frame around the scene, resolved by the entry builder from the
 * header and the stack's frame policy. `stack`: the stack the scene is written against. */
export type RootScene = {id: string; beat: number; frameless?: boolean; stack?: StackId; Component: React.ComponentType};
export type RootConfig = {timings: VoiceTimings; scenes: RootScene[]};

/** Input props shared by every composition. All optional: defaults are the style's landscape format. */
export type FormatProps = {fps?: number; width?: number; height?: number};
export type SceneCompositionProps = FormatProps & {
  /** Seconds rendered after the scene's last frame, for trimming in the editor. */
  handleSeconds?: number;
};
export type FullCompositionProps = FormatProps & {
  clips: ClipSpec[];
  /** File in the bundle's public dir (the project's assets/); null renders silent. */
  audio?: string | null;
};

/** One picture: scene-local `frame` of scene `sceneId`, exactly as composition scene-<id> shows it. */
export type Shot = {sceneId: string; frame: number};
export type ShotsCompositionProps = SceneCompositionProps & {
  /** Frame i of the composition shows shots[i]. Shots of one scene stand next to each other, so a
   * scene is mounted once however many of its frames are asked for. */
  shots?: Shot[];
};

export const sceneCompositionId = (sceneId: string) => `scene-${sceneId}`;
export const FULL_COMPOSITION_ID = 'full';
export const SHOTS_COMPOSITION_ID = 'shots';
export const DEFAULT_FORMAT = style.canvas.formats.landscape;
const DEFAULT_HANDLE_SECONDS = 1;

const formatOf = (p: FormatProps) => ({
  fps: p.fps ?? DEFAULT_FORMAT.fps,
  width: p.width ?? DEFAULT_FORMAT.width,
  height: p.height ?? DEFAULT_FORMAT.height,
});

/** Scene length (cut to cut) in frames at `fps`; throws with the scene id when the beat is missing. */
const beatFrames = (timings: VoiceTimings, scene: {id: string; beat: number}, fps: number) => {
  const slot = timelineFor(timings, fps).scenes[scene.beat];
  if (!slot) throw new Error(`scene ${scene.id}: beat ${scene.beat} does not exist (timings have ${timings.beats.length} beats)`);
  return slot.frames;
};

export const makeRoot = ({timings, scenes}: RootConfig): React.FC => {
  const entries: Record<string, SceneEntry> = {};
  for (const s of scenes) entries[s.id] = {id: s.id, beat: s.beat, frameless: s.frameless, stack: s.stack, Component: s.Component};

  // One component per scene, created once so React keeps the same element type across frames.
  const sceneComps = scenes.map((s) => {
    const entry = entries[s.id];
    const Clip: React.FC<SceneCompositionProps> = () => {
      const {fps} = useVideoConfig();
      return <SceneClip entry={entry} frames={beatFrames(timings, s, fps)} timings={timings} />;
    };
    Clip.displayName = `SceneClip(${s.id})`;
    const metadata: CalculateMetadataFunction<SceneCompositionProps> = ({props}) => {
      const f = formatOf(props);
      const handle = Math.round((props.handleSeconds ?? DEFAULT_HANDLE_SECONDS) * f.fps);
      return {...f, durationInFrames: beatFrames(timings, s, f.fps) + handle};
    };
    return {scene: s, Clip, metadata};
  });

  const Full: React.FC<FullCompositionProps> = ({clips, audio = 'voiceover.wav'}) => (
    <ProjectVideo clips={clips} scenes={entries} timings={timings} audioSrc={audio ? staticFile(audio) : null} fades catchErrors={false} />
  );

  // A shot shows a scene inside a sequence as long as the scene's own composition, frozen at the
  // frame asked for: the scene sees the same length, size and frame as in scene-<id>, so the
  // picture is the same. Keyed by scene, so consecutive shots of one scene keep it mounted.
  const Shots: React.FC<ShotsCompositionProps> = ({shots = [], handleSeconds = DEFAULT_HANDLE_SECONDS}) => {
    const i = useCurrentFrame();
    const {fps} = useVideoConfig();
    const shot = shots[Math.min(Math.max(0, i), shots.length - 1)];
    const entry = shot ? entries[shot.sceneId] : undefined;
    if (!shot || !entry) throw new Error(shot ? `shots: scene ${shot.sceneId} is not in this bundle` : 'shots: no shots were given');
    const frames = beatFrames(timings, entry, fps);
    return (
      <Freeze key={shot.sceneId} frame={shot.frame}>
        <Sequence durationInFrames={frames + Math.round(handleSeconds * fps)} layout="none">
          <SceneClip entry={entry} frames={frames} timings={timings} />
        </Sequence>
      </Freeze>
    );
  };

  // A sequence cannot outlast its composition, so the composition is as long as its longest scene
  // (and has a frame for every shot); whoever renders it asks for the first shots.length frames.
  const shotsMetadata: CalculateMetadataFunction<ShotsCompositionProps> = ({props}) => {
    const f = formatOf(props);
    const handle = Math.round((props.handleSeconds ?? DEFAULT_HANDLE_SECONDS) * f.fps);
    const shots = props.shots ?? [];
    const longest = shots.reduce((n, shot) => (entries[shot.sceneId] ? Math.max(n, beatFrames(timings, entries[shot.sceneId], f.fps) + handle) : n), 0);
    return {...f, durationInFrames: Math.max(1, shots.length, longest)};
  };

  const fullMetadata: CalculateMetadataFunction<FullCompositionProps> = ({props}) => {
    const end = (props.clips ?? []).reduce((n, c) => Math.max(n, c.from + c.frames), 0);
    return {...formatOf(props), durationInFrames: Math.max(1, end)};
  };

  const Root: React.FC = () => (
    <>
      {sceneComps.map(({scene, Clip, metadata}) => (
        <Composition
          key={scene.id}
          id={sceneCompositionId(scene.id)}
          component={Clip}
          defaultProps={{handleSeconds: DEFAULT_HANDLE_SECONDS} as SceneCompositionProps}
          calculateMetadata={metadata}
        />
      ))}
      <Composition
        id={SHOTS_COMPOSITION_ID}
        component={Shots}
        defaultProps={{shots: [], handleSeconds: DEFAULT_HANDLE_SECONDS} as ShotsCompositionProps}
        calculateMetadata={shotsMetadata}
      />
      <Composition
        id={FULL_COMPOSITION_ID}
        component={Full}
        defaultProps={{clips: [], audio: 'voiceover.wav'} as FullCompositionProps}
        calculateMetadata={fullMetadata}
      />
    </>
  );
  return Root;
};
