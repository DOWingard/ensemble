// Typeset maths via MathJax 4 (font from style.math.font), rendered in-browser to SVG.
// MathJax is loaded once per render tab; rendering blocks until ready. It comes from the copy
// served beside the page (`/mathjax`, fonts under `/mathjax-fonts`), so a render works offline;
// where nothing serves that copy, the same version is fetched from the jsDelivr CDN instead.
import React, {useEffect, useState} from 'react';
import {cancelRender, continueRender, delayRender, useCurrentFrame} from 'remotion';
import {EASE, FONT, S, prog, useUnits} from '../style';
import {log} from '../lib/log';

const MATHJAX_VERSION = '4.1.3';
const CDN = 'https://cdn.jsdelivr.net/npm';
type Source = {script: string; fonts: string; local: boolean};
const sources = (): Source[] => [
  {script: new URL('mathjax/tex-svg.js', document.baseURI).href, fonts: new URL('mathjax-fonts', document.baseURI).href, local: true},
  {script: `${CDN}/mathjax@${MATHJAX_VERSION}/tex-svg.js`, fonts: `${CDN}/@mathjax`, local: false},
];

type MJ = {startup: {promise: Promise<void>}; tex2svgPromise: (tex: string, o: object) => Promise<HTMLElement>};
declare global {
  interface Window {
    MathJax: MJ | Record<string, unknown>;
  }
}

/** Loads MathJax from one source; rejects when the script is missing or is not MathJax. */
const loadFrom = (src: Source): Promise<MJ> =>
  new Promise((resolve, reject) => {
    window.MathJax = {
      // Where MathJax looks for the font named in the style file (and any glyph ranges it loads later).
      loader: {paths: {fonts: src.fonts}},
      output: {font: S.math.font, fontCache: 'none', mtextInheritFont: false, mtextFont: FONT.body},
      startup: {typeset: false},
    };
    const el = document.createElement('script');
    el.src = src.script;
    el.async = true;
    const fail = (why: string) => {
      el.remove();
      reject(new Error(`${why}: ${src.script}`));
    };
    el.onload = () => {
      const started = (window.MathJax as Partial<MJ>).startup?.promise;
      // A server that answers every path with a page would "load" without defining MathJax.
      if (!started) return fail('the file is not MathJax');
      started.then(() => resolve(window.MathJax as MJ), (e) => fail(`MathJax did not start (${(e as Error)?.message ?? e})`));
    };
    el.onerror = () => fail('failed to load');
    document.head.appendChild(el);
  });

let ready: Promise<MJ> | null = null;
const loadMathJax = (): Promise<MJ> => {
  if (ready) return ready;
  ready = (async () => {
    const t0 = performance.now();
    let last: unknown = null;
    for (const src of sources()) {
      try {
        const mj = await loadFrom(src);
        log('info', 'Tex', 'MathJax ready', {font: S.math.font, local: src.local, ms: Math.round(performance.now() - t0)});
        return mj;
      } catch (e) {
        last = e;
        // The local copy is the normal path; falling back means this render needs the network.
        log(src.local ? 'warn' : 'error', 'Tex', src.local ? 'no local MathJax beside the page; trying the CDN' : 'MathJax could not be loaded (network?)', {url: src.script}, e);
      }
    }
    throw last;
  })();
  return ready;
};

const cache = new Map<string, string>();
const render = async (tex: string) => {
  const hit = cache.get(tex);
  if (hit) return hit;
  const mj = await loadMathJax();
  await document.fonts.ready; // \text{} is set in the body face, measured from the loaded font
  const node = await mj.tex2svgPromise(tex, {display: true});
  const svg = node.querySelector('svg');
  if (!svg) throw new Error(`MathJax produced no SVG for: ${tex}`);
  if (node.querySelector('[data-mjx-error]')) log('error', 'Tex', 'TeX error', {tex});
  cache.set(tex, svg.outerHTML);
  return svg.outerHTML;
};

type Props = {
  /** TeX split into terms; each term fades in separately (per-term entrance). */
  terms: string[];
  start?: number;
  size?: number;
  /** Colour of uncoloured parts (used to dim earlier derivation steps). */
  color?: string;
  style?: React.CSSProperties;
};

export const Tex: React.FC<Props> = ({terms, start = 0, size, color, style}) => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const tex = terms.map((t, i) => `\\class{mjt${i}}{${t}}`).join('');
  const [svg, setSvg] = useState(() => cache.get(tex) ?? null);
  const [handle] = useState(() => (cache.has(tex) ? null : delayRender(`tex: ${tex.slice(0, 40)}`)));
  const [uid] = useState(() => `tex${Math.random().toString(36).slice(2, 8)}`);

  useEffect(() => {
    if (svg) return;
    render(tex)
      .then((s) => {
        setSvg(s);
        if (handle !== null) continueRender(handle);
      })
      .catch((e) => {
        log('error', 'Tex', 'render failed', {tex}, e);
        cancelRender(e);
      });
  }, [tex, svg, handle]);

  const stagger = f(S.motion.stagger) * 2;
  const css = terms
    .map((_, i) => `#${uid} .mjt${i}{opacity:${prog(frame, start + i * stagger, dur('short'), EASE.enter).toFixed(3)}}`)
    .join('');
  return (
    <div id={uid} style={{fontSize: px(size ?? S.math.size.standard), color: color ?? S.math.defaultColor, lineHeight: 0, transition: 'none', ...style}}>
      <style>{css}</style>
      {svg && <div dangerouslySetInnerHTML={{__html: svg}} />}
    </div>
  );
};
