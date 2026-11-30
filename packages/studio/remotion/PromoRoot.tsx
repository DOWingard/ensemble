// Remotion root for promo render bundles (Shorts and thumbnails). The server generates an entry that
// imports the placed scenes plus the promo assets to render and calls
// registerRoot(makePromoRoot({...})). Compositions:
//   short-<id>  1080×1920 at the project fps, length from the asset's `// @short seconds=` header
//   thumb-<id>  1920×1080, one frame
// A separate root from Root.tsx so promo code never enters the scene clips' cache hash.
import React from 'react';
import {Composition, staticFile} from 'remotion';
import {ASSET_FORMAT, type VoiceTimings} from '../shared/types';
import type {ClipSpec, SceneEntry} from '../runtime/composition';
import {PromoProvider, type PromoProject} from '../runtime/promo';
import type {RootScene} from './Root';

export type PromoAsset = {kind: 'short' | 'thumbnail'; id: string; seconds?: number; Component: React.ComponentType};
export type PromoRootConfig = {timings: VoiceTimings; scenes: RootScene[]; assets: PromoAsset[]};
export type PromoCompositionProps = {
  fps: number;
  /** The long-form composition size the scenes are drawn for. */
  sourceWidth: number;
  sourceHeight: number;
  clips: ClipSpec[];
  /** Voiceover file in the bundle's public dir (the project's assets/); null renders silent. */
  audio: string | null;
  /** The project mix (every audio channel) to play instead of the bare voiceover; set for Short renders. */
  audioUrl?: string | null;
};

export const promoCompositionId = (kind: 'short' | 'thumbnail', id: string) => `${kind === 'short' ? 'short' : 'thumb'}-${id}`;

export const makePromoRoot = ({timings, scenes, assets}: PromoRootConfig): React.FC => {
  const entries: Record<string, SceneEntry> = {};
  for (const s of scenes) entries[s.id] = {id: s.id, beat: s.beat, frameless: s.frameless, stack: s.stack, Component: s.Component};

  const comps = assets.map((a) => {
    const Asset = a.Component;
    const Comp: React.FC<PromoCompositionProps> = ({clips, audio, audioUrl, sourceWidth, sourceHeight}) => {
      const audioSrc = audioUrl ?? (audio ? staticFile(audio) : null);
      const value: PromoProject = {clips, scenes: entries, timings, audioSrc, width: sourceWidth, height: sourceHeight, catchErrors: false};
      return (
        <PromoProvider value={value}>
          <Asset />
        </PromoProvider>
      );
    };
    Comp.displayName = `Promo(${a.id})`;
    return {a, Comp};
  });

  const Root: React.FC = () => (
    <>
      {comps.map(({a, Comp}) => (
        <Composition
          key={a.id}
          id={promoCompositionId(a.kind, a.id)}
          component={Comp}
          defaultProps={{fps: 60, sourceWidth: 1920, sourceHeight: 1080, clips: [], audio: null, audioUrl: null} as PromoCompositionProps}
          calculateMetadata={({props}) => ({
            fps: props.fps,
            width: ASSET_FORMAT[a.kind].width,
            height: ASSET_FORMAT[a.kind].height,
            durationInFrames: a.kind === 'short' ? Math.max(1, Math.round((a.seconds ?? 15) * props.fps)) : 1,
          })}
        />
      ))}
    </>
  );
  return Root;
};
