// The cards of the lab. A card is one decision: the token it sets, the control that sets it, and
// the contexts it is judged in (a composition and the stretch of it that shows the effect).
import type React from 'react';
import {GraphicShowcase, GraphicShowcase_FRAMES} from '@stack/demo/GraphicShowcase';
import {DEMO_SCENES, StyleDemo} from '@stack/demo/StyleDemo';
import {S} from '@stack/style';
import {totalFrames} from '@stack/style/Frame';

export type Context = {name: string; component: React.ComponentType; durationInFrames: number; from: number; to: number};
export type SliderCard = {id: string; title: string; question: string; token: string; control: 'slider'; min: number; max: number; step: number; unit: string; dependsOn: string[]; contexts: Context[]};
export type Card = SliderCard;

const fps = S.canvas.formats.landscape.fps;
const styleDemoFrames = totalFrames(DEMO_SCENES, fps);

export const CARDS: Card[] = [
  {
    id: 'duration-medium',
    title: 'Medium duration',
    question: 'How long should an ordinary entrance take: a bar growing, a line drawing on, a label fading up?',
    token: 'motion.durations.medium',
    control: 'slider',
    min: 0.2,
    max: 2,
    step: 0.05,
    unit: 's',
    dependsOn: [],
    contexts: [
      {name: 'Mathematical page', component: StyleDemo, durationInFrames: styleDemoFrames, from: 0, to: Math.min(styleDemoFrames - 1, 8 * fps)},
      {name: 'Graphic scene', component: GraphicShowcase, durationInFrames: GraphicShowcase_FRAMES, from: 0, to: Math.min(GraphicShowcase_FRAMES - 1, 8 * fps)},
    ],
  },
];
