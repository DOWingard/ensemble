// The preview compositions of the story stack. They exist to be looked at. The showcase (a market
// square with two figures, and the sheets of those figures) is what the stills of a style preview
// are taken from: it shows what the stack draws at the level of detail a channel's own world has.
// The probe (a plain yard, one figure and its sheets) is what the golden frames are taken from: it
// is small on purpose, so a change in the engine shows in a few frames that are quick to draw.

import React from 'react';
import {Composition} from 'remotion';
import {StoryScene, StorySheet} from '../scene';
import {PROBE, probeClock, probeCrate, probeDirect, probeFigure, probeYard, sheetClock} from './probe';
import {showcaseClock, showcaseDirect, showcaseSquare} from './showcase';
import {showcaseKeeper, showcaseVisitor} from './showcase.cast';

const RIGS = [probeFigure];
const ARTS = [probeCrate];

const Probe: React.FC = () => <StoryScene set={probeYard} direct={probeDirect} scene={probeClock} />;
const Poses: React.FC = () => <StorySheet rigs={RIGS} arts={ARTS} mode="poses" scene={sheetClock} />;
const Visemes: React.FC = () => <StorySheet rigs={RIGS} mode="visemes" scene={sheetClock} />;
const Showcase: React.FC = () => <StoryScene set={showcaseSquare} direct={showcaseDirect} scene={showcaseClock} />;
const Cast: React.FC = () => <StorySheet rigs={[showcaseKeeper, showcaseVisitor]} mode="poses" scene={sheetClock} />;
const Mouths: React.FC = () => <StorySheet rigs={[showcaseKeeper]} mode="visemes" scene={sheetClock} />;

export const Root: React.FC = () => (
  <>
    <Composition id="story-showcase" component={Showcase} durationInFrames={PROBE.frames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
    <Composition id="story-cast" component={Cast} durationInFrames={PROBE.sheetFrames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
    <Composition id="story-mouths" component={Mouths} durationInFrames={PROBE.sheetFrames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
    <Composition id="story-probe" component={Probe} durationInFrames={PROBE.frames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
    <Composition id="story-poses" component={Poses} durationInFrames={PROBE.sheetFrames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
    <Composition id="story-visemes" component={Visemes} durationInFrames={PROBE.sheetFrames} fps={PROBE.fps} width={PROBE.width} height={PROBE.height} />
  </>
);
