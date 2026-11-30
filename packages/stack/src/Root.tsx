import React from 'react';
import {Composition} from 'remotion';
import {ProjectCompositions} from 'video-project';
import {S} from './style';
import {totalFrames} from './style/Frame';
import {DEMO_SCENES, StyleDemo} from './demo/StyleDemo';
import {FigureLab, FigureLab_FRAMES} from './demo/FigureLab';
import {PropsDemo, PropsDemo_FRAMES} from './demo/PropsDemo';
import {GlobeDemo, GlobeDemo_FRAMES} from './demo/GlobeDemo';
import {GlProbe} from './three/GlProbe';
import {FIGHT_SECONDS, FightDemo} from './demo/fight/FightDemo';
import {ThreeCastSheet, ThreeCastSheet_FRAMES} from './demo/showcase/ThreeCastSheet';
import {ThreeShowcase, ThreeShowcase_FRAMES} from './demo/showcase/ThreeShowcase';
import {GraphicShowcase, GraphicShowcaseLit, GraphicShowcase_FRAMES} from './demo/GraphicShowcase';

const {width, height, fps} = S.canvas.formats.landscape;

export const Root: React.FC = () => (
  <>
    <Composition id="StyleDemo" component={StyleDemo} durationInFrames={totalFrames(DEMO_SCENES, fps)} fps={fps} width={width} height={height} />
    <Composition id="FigureLab" component={FigureLab} durationInFrames={FigureLab_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="PropsDemo" component={PropsDemo} durationInFrames={PropsDemo_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="GlobeDemo" component={GlobeDemo} durationInFrames={GlobeDemo_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="GraphicShowcase" component={GraphicShowcase} durationInFrames={GraphicShowcase_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="GraphicShowcaseLit" component={GraphicShowcaseLit} durationInFrames={GraphicShowcase_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="GlProbe" component={GlProbe} durationInFrames={30} fps={fps} width={640} height={360} />
    <Composition id="FightDemo" component={FightDemo} durationInFrames={FIGHT_SECONDS * fps} fps={fps} width={width} height={height} />
    <Composition id="ThreeShowcase" component={ThreeShowcase} durationInFrames={ThreeShowcase_FRAMES} fps={fps} width={width} height={height} />
    <Composition id="ThreeCastSheet" component={ThreeCastSheet} durationInFrames={ThreeCastSheet_FRAMES} fps={fps} width={width} height={height} />
    <ProjectCompositions />
  </>
);
