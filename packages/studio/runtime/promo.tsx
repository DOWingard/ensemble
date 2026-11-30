// Building blocks for promo assets (promo/shorts/<id>/Short.tsx, promo/thumbnails/<id>/Thumbnail.tsx),
// imported as `@studio/promo`. A Short is rebuilt from the video's own scene code: ProjectWindow
// plays the real scenes live (no exported mp4), cropped and scaled into any box of the 9:16 frame,
// so it can reframe, pan and cut between moments. The host (the studio Player in the browser, or
// remotion/PromoRoot.tsx in a render bundle) supplies the project through PromoProvider.
//
// Kept out of remotion/Root.tsx's import graph on purpose: that graph is part of every scene clip's
// cache hash, so promo changes never re-render scene clips.
import React, {createContext, useContext, useMemo} from 'react';
import {AbsoluteFill, Audio, Freeze, Sequence, useCurrentFrame, useVideoConfig} from 'remotion';
import {C} from '@stack/style';
import {loadFont as loadManrope} from '@remotion/google-fonts/Manrope';
import type {VoiceTimings} from '../shared/types';
import {ProjectVideo, type ClipSpec, type SceneEntry} from './composition';

const {fontFamily: MANROPE} = loadManrope('normal', {weights: ['800']});

export type PromoProject = {
  clips: ClipSpec[];
  scenes: Record<string, SceneEntry>;
  timings: VoiceTimings;
  /** The video's sound: the project mix (voiceover and background audio with the studio's faders
   * and ducking), or the bare voiceover until the mix is ready; null = silent. */
  audioSrc: string | null;
  /** Size of the long-form composition the scenes are drawn for (1920×1080). */
  width: number;
  height: number;
  /** Preview only: a broken scene shows an error card instead of crashing the asset. */
  catchErrors?: boolean;
};

const Ctx = createContext<PromoProject | null>(null);

export const PromoProvider: React.FC<{value: PromoProject; children: React.ReactNode}> = ({value, children}) => <Ctx.Provider value={value}>{children}</Ctx.Provider>;

/** The project the asset is cut from: clips, scenes, timings, sound, long-form size. */
export const usePromo = (): PromoProject => {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('@studio/promo components must be rendered inside the studio (PromoProvider is missing)');
  return ctx;
};

export type Box = {x: number; y: number; w: number; h: number};

/** YouTube Shorts UI overlays (1080×1920 px): title/channel/description at the bottom, action
 * buttons on the right, search/menu at the top. Keep text and the subject outside these bands. */
export const SHORTS_SAFE = {top: 220, bottom: 440, right: 150, left: 60} as const;
/** The 1080×1920 area clear of every Shorts overlay. */
export const SHORTS_SAFE_BOX: Box = {x: SHORTS_SAFE.left, y: SHORTS_SAFE.top, w: 1080 - SHORTS_SAFE.left - SHORTS_SAFE.right, h: 1920 - SHORTS_SAFE.top - SHORTS_SAFE.bottom};

export type ProjectWindowProps = {
  /** Project time (seconds) shown at this component's frame 0; it then plays forward in real time. */
  start: number;
  /** Where the window sits in the asset frame (asset px). Default: the whole frame. */
  box?: Box;
  /** Part of the long-form frame (1920×1080 px) to show; scaled to cover `box`, centred. Default: all of it. */
  crop?: Box;
  /** Fade-through-black at act boundaries, as in the video (default true). */
  fades?: boolean;
  style?: React.CSSProperties;
};

/** A live window onto the long-form video: the real scenes from project time `start`, cropped to
 * `crop` and scaled to cover `box`. Silent (add <Voice> for the sound). */
export const ProjectWindow: React.FC<ProjectWindowProps> = ({start, box, crop, fades = true, style}) => {
  const p = usePromo();
  const {fps, width, height} = useVideoConfig();
  const b = box ?? {x: 0, y: 0, w: width, h: height};
  const c = crop ?? {x: 0, y: 0, w: p.width, h: p.height};
  const s = Math.max(b.w / c.w, b.h / c.h);
  const ox = (b.w - c.w * s) / 2 - c.x * s;
  const oy = (b.h - c.h * s) / 2 - c.y * s;
  const from = Math.round(start * fps);
  return (
    <div style={{position: 'absolute', left: b.x, top: b.y, width: b.w, height: b.h, overflow: 'hidden', ...style}}>
      <div style={{position: 'absolute', left: 0, top: 0, width: p.width, height: p.height, transformOrigin: '0 0', transform: `translate(${ox}px, ${oy}px) scale(${s})`}}>
        {/* width/height make the scenes see the long-form composition size, not the asset's. */}
        <Sequence from={-from} width={p.width} height={p.height} name={`ProjectWindow ${start.toFixed(2)}s`}>
          <ProjectVideo clips={p.clips} scenes={p.scenes} timings={p.timings} audioSrc={null} fades={fades} catchErrors={!!p.catchErrors} />
        </Sequence>
      </div>
    </div>
  );
};

/** One frozen frame of the long-form video at project time `at` (seconds); for thumbnails. */
export const ProjectFrame: React.FC<Omit<ProjectWindowProps, 'start'> & {at: number}> = ({at, ...rest}) => {
  const {fps} = useVideoConfig();
  return (
    <Freeze frame={Math.round(at * fps)}>
      <ProjectWindow start={0} {...rest} />
    </Freeze>
  );
};

/** The video's sound from project time `start` to `end` (seconds), starting at this component's
 * frame 0: the voiceover with the background audio under it, mixed as in the studio. */
export const Voice: React.FC<{start: number; end: number; volume?: number}> = ({start, end, volume = 1}) => {
  const p = usePromo();
  const {fps} = useVideoConfig();
  if (!p.audioSrc) return null;
  const from = Math.round(start * fps);
  return <Audio src={p.audioSrc} trimBefore={from} durationInFrames={Math.max(1, Math.round(end * fps) - from)} volume={volume} />;
};

// ---------- captions ----------

type W = {t: string; s: number; e: number};
const clean = (t: string) => t.replace(/[.,;:]$/, '');
const bare = (t: string) => t.toLowerCase().replace(/[^a-z0-9']/g, '');

export type CaptionsProps = {
  /** Project-time window (seconds) the captions cover; frame 0 here = `start`. */
  start: number;
  end: number;
  /** Top edge of the caption line in asset px (default just above the bottom Shorts overlay). */
  top?: number;
  /** Font size in px (default 96; never under 28). */
  size?: number;
  /** Lower-cased words drawn in a colour (keywords in their visual's colour), e.g. {revenue: F.orange.primary}. */
  colors?: Record<string, string>;
  /** Names that must stay on one caption, lower case, e.g. ['bone saver']. */
  keep?: string[];
  maxWords?: number;
  maxChars?: number;
  /** Default: uppercase (Shorts captions); false keeps sentence case. */
  uppercase?: boolean;
  /** Fill colour of words not spoken yet as an opacity (default 0.35). */
  pendingOpacity?: number;
};

/** Splits narration words into one-line captions: punctuation ends a phrase; inside a phrase the
 * cut points minimise caption count, then orphaned short words, then uneven lengths. */
const chunkWords = (ws: W[], maxWords: number, maxChars: number, keep: Set<string>): W[][] => {
  const len = (c: W[]) => c.map((w) => clean(w.t)).join(' ').length;
  const cost = (cs: W[][]) => {
    if (cs.some((c) => c.length > maxWords || (c.length > 1 && len(c) > maxChars))) return Infinity;
    for (let k = 1; k < cs.length; k++) if (keep.has(`${bare(cs[k - 1][cs[k - 1].length - 1].t)} ${bare(cs[k][0].t)}`)) return Infinity;
    const orphans = cs.filter((c) => c.length === 1 && clean(c[0].t).length <= 4).length;
    const lens = cs.map(len);
    return cs.length * 100 + orphans * 60 + (Math.max(...lens) - Math.min(...lens));
  };
  const split = (p: W[]): W[][] => {
    if (p.length > 14) return [...split(p.slice(0, 7)), ...split(p.slice(7))];
    let best: W[][] = p.map((w) => [w]);
    let bestCost = Infinity;
    for (let mask = 0; mask < 1 << (p.length - 1); mask++) {
      const cs: W[][] = [[p[0]]];
      for (let i = 1; i < p.length; i++) {
        if (mask & (1 << (i - 1))) cs.push([p[i]]);
        else cs[cs.length - 1].push(p[i]);
      }
      const c = cost(cs);
      if (c < bestCost) {
        bestCost = c;
        best = cs;
      }
    }
    return best;
  };
  const phrases: W[][] = [[]];
  for (const w of ws) {
    phrases[phrases.length - 1].push(w);
    if (/[.,!?;:]$/.test(w.t)) phrases.push([]);
  }
  return phrases.filter((x) => x.length).flatMap(split);
};

/** Word-by-word burned-in captions of the narration between `start` and `end` (Manrope 800,
 * the channel's Shorts caption style): one line at a time, spoken words lit, keywords coloured. */
export const Captions: React.FC<CaptionsProps> = ({start, end, top, size = 96, colors = {}, keep = [], maxWords = 3, maxChars = 16, uppercase = true, pendingOpacity = 0.35}) => {
  const p = usePromo();
  const frame = useCurrentFrame();
  const {fps, width, height} = useVideoConfig();
  const keepKey = keep.join('|');
  const chunks = useMemo(() => {
    const ws = p.timings.words.filter((w) => w.start >= start - 0.05 && w.start < end).map((w) => ({t: w.text, s: w.start, e: w.end}));
    return chunkWords(ws, maxWords, maxChars, new Set(keep.map((k) => k.toLowerCase())));
  }, [p.timings, start, end, maxWords, maxChars, keepKey]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!chunks.length) return null;
  const t = start + frame / fps;
  let idx = chunks.findIndex((c, i) => t >= c[0].s && (i === chunks.length - 1 || t < chunks[i + 1][0].s));
  if (idx < 0) idx = t < chunks[0][0].s ? 0 : chunks.length - 1;
  const fontSize = Math.max(28, size);
  const y = top ?? height - SHORTS_SAFE.bottom - fontSize * 1.4;
  return (
    <div style={{position: 'absolute', top: y, left: SHORTS_SAFE.left, width: width - SHORTS_SAFE.left - SHORTS_SAFE.right, display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: `0 ${Math.round(fontSize * 0.34)}px`}}>
      {chunks[idx].map((w, i) => (
        <span
          key={i}
          style={{
            fontFamily: MANROPE,
            fontWeight: 800,
            fontSize,
            lineHeight: 1.15,
            textTransform: uppercase ? 'uppercase' : 'none',
            color: colors[bare(w.t)] ?? C.text,
            opacity: t >= w.s ? 1 : pendingOpacity,
            WebkitTextStroke: `${Math.round(fontSize / 10)}px ${C.canvas}`,
            paintOrder: 'stroke fill',
            display: 'inline-block',
          }}
        >
          {clean(w.t)}
        </span>
      ))}
    </div>
  );
};

/** The channel canvas as the asset background. */
export const Canvas: React.FC<{children?: React.ReactNode}> = ({children}) => <AbsoluteFill style={{backgroundColor: C.canvas}}>{children}</AbsoluteFill>;
