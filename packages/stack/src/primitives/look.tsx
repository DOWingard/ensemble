// Colour tokens of the graphic register. A "look" decides how silhouettes meet the canvas: light
// figures on the dark canvas, or dark figures against a flat lighter backdrop panel. Every graphic
// primitive reads its default colours from the active look, so a scene switches looks in one place.
import React, {createContext, useContext} from 'react';
import {S, ramp} from '../style';
import {log} from '../lib/log';

const G = S.registers.graphic;
export type LookName = keyof typeof G.looks;

export type Look = {
  name: LookName;
  /** Colour directly behind figures: the backdrop panel when the look has one, else the canvas. */
  bg: string;
  /** Flat backdrop panel colour, or null when figures stand on the bare canvas. */
  backdrop: string | null;
  /** Figure silhouette fill. */
  figure: string;
  /** Far limbs of a figure: the figure colour mixed toward bg. */
  figureFar: string;
  /** Prop and set outlines. */
  ink: string;
  /** Prop and set flat fills. */
  fill: string;
  /** Flat tones for set layers by depth: far (bg layer) and middle distance. */
  depth: {bg: string; mid: string};
};

export const lookTokens = (name: LookName): Look => {
  const l = G.looks[name];
  if (!l) {
    log('error', 'look', 'unknown look name in style file', {name, known: Object.keys(G.looks)});
    throw new Error(`unknown graphic look "${String(name)}"`);
  }
  const bg = l.backdrop ?? S.surface.canvas;
  return {
    name,
    bg,
    backdrop: l.backdrop,
    figure: l.figure,
    figureFar: ramp([l.figure, bg], G.figure.farMix),
    ink: l.ink,
    fill: l.fill,
    depth: {bg: ramp([bg, l.figure], l.depthMix.bg), mid: ramp([bg, l.figure], l.depthMix.mid)},
  };
};

const DEFAULT_LOOK = lookTokens(G.look as LookName);
const Ctx = createContext<Look>(DEFAULT_LOOK);

/** Sets the look for everything inside (default: registers.graphic.look from the style file). */
export const LookProvider: React.FC<{look: LookName; children: React.ReactNode}> = ({look, children}) => (
  <Ctx.Provider value={lookTokens(look)}>{children}</Ctx.Provider>
);

export const useLook = () => useContext(Ctx);
