// What a story scene file imports: the host element a scene returns, the sheet for looking at
// assets by themselves, and the types of the stage a direction is written against.
//
// Loading this module connects the package to the page: the style becomes the look, the style's
// fonts become the fonts of canvas text, and the host gets the browser-side parts of a mount.

import './style';
import {World} from './engine/world';
import {fontsReady} from './fonts';
import {setMountEnv} from './host/mount';

setMountEnv({
  fontsReady,
  createCanvas: () => document.createElement('canvas'),
  createWorld: (canvas, o) => new World(canvas, o),
});

export {StoryScene, type StorySceneProps} from './host/StoryScene';
export {StorySheet, type StorySheetProps, type SheetMode} from './host/StorySheet';
export type {Direct, SceneClock} from './host/mount';
export {defineSet, type Actor, type ActorOpts, type Node, type PropOpts, type SetDef, type Stage} from './engine/stage';
export type {Cam, CardOpts, Place, Vec3} from './engine/types';
export type {World} from './engine/world';
export type {Ease} from './engine/anim';
