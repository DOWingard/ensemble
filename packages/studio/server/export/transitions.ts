// Scene fade lengths from the project's style (transitions.scene): the same values the runtime's
// FadeShell reads, so every export fades exactly where the preview does.
import fs from 'node:fs';
import {log} from '../log';
import {styleFileOf} from '../style';

export type SceneTransitions = {fadeIn: number; fadeOut: number};

const DEFAULT_FADE_SECONDS = 0.5;

/** Fade from black / to black at scene cuts, seconds; 0.5 s each when the style file is unreadable. */
export const readSceneTransitions = (projectDir: string): SceneTransitions => {
  const styleFile = styleFileOf(projectDir);
  try {
    const style = JSON.parse(fs.readFileSync(styleFile, 'utf8')) as {transitions?: {scene?: {fadeIn?: number; fadeOut?: number}}};
    const sc = style.transitions?.scene ?? {};
    return {
      fadeIn: typeof sc.fadeIn === 'number' ? sc.fadeIn : DEFAULT_FADE_SECONDS,
      fadeOut: typeof sc.fadeOut === 'number' ? sc.fadeOut : DEFAULT_FADE_SECONDS,
    };
  } catch (e) {
    log('warn', 'export.transitions', 'cannot read scene transitions from the style file; using 0.5 s fades', {styleFile}, e);
    return {fadeIn: DEFAULT_FADE_SECONDS, fadeOut: DEFAULT_FADE_SECONDS};
  }
};

/** FadeShell's fade lengths in frames at `fps`, and whether a clip of `frames` fades at all (it
 * does not when both fades would not fit). */
export const fadeFrames = (t: SceneTransitions, fps: number) => {
  // A fade the style gives no length is a hard cut: no frame of black.
  const tin = Math.round(t.fadeIn * fps);
  const tout = Math.round(t.fadeOut * fps);
  return {tin, tout, fits: (frames: number) => frames > tin + tout};
};
