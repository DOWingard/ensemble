import React from 'react';
import {AbsoluteFill, Series, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {C, S} from './index';

/** Channel frame: solid canvas, content in the text colour. */
export const Frame: React.FC<{children: React.ReactNode}> = ({children}) => (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
    <AbsoluteFill style={{color: C.text}}>{children}</AbsoluteFill>
  </AbsoluteFill>
);

/** One scene with the channel transition: fade from black in, fade to black out, never overlapping. */
const SceneShell: React.FC<{children: React.ReactNode; frames: number}> = ({children, frames}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const tin = Math.round(S.transitions.scene.fadeIn * fps);
  const tout = Math.round(S.transitions.scene.fadeOut * fps);
  // A fade without length is a hard cut: nothing is drawn over the scene, not even for one frame.
  const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;
  const black =
    frames > tin + tout
      ? Math.max(tin > 0 ? interpolate(frame, [0, tin], [1, 0], clamp) : 0, tout > 0 ? interpolate(frame, [frames - tout, frames], [0, 1], clamp) : 0)
      : 0;
  return (
    <AbsoluteFill>
      {children}
      <AbsoluteFill style={{backgroundColor: '#000', opacity: black}} />
    </AbsoluteFill>
  );
};

/** frameless: the scene draws its own Frame(s), e.g. side-by-side comparisons. */
export type SceneDef = {seconds: number; component: React.FC; frameless?: boolean};

/** Plays scenes back to back with fade-through-black between them. */
export const Scenes: React.FC<{scenes: SceneDef[]}> = ({scenes}) => {
  const {fps} = useVideoConfig();
  return (
    <Series>
      {scenes.map((s, i) => {
        const frames = Math.round(s.seconds * fps);
        const Comp = s.component;
        return (
          <Series.Sequence key={i} durationInFrames={frames}>
            <SceneShell frames={frames}>
              {s.frameless ? (
                <Comp />
              ) : (
                <Frame>
                  <Comp />
                </Frame>
              )}
            </SceneShell>
          </Series.Sequence>
        );
      })}
    </Series>
  );
};

export const totalFrames = (scenes: SceneDef[], fps: number) => scenes.reduce((n, s) => n + Math.round(s.seconds * fps), 0);
