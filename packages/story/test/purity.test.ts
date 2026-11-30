// Purity of the package and of the host that shows a story scene.
//
// The first part reads the sources: a frame must be a function of its number, so nothing in the
// package may reach for chance, the wall clock, the network or a canvas of its own, and only the
// two bridge modules may see the style and the math package.
//
// The second part drives the host's pure parts with a fake world: the stage clock and the mount
// key, the mount sequence and its failure paths, the cache, frame purity through a mount, the
// font list check, the sheet layout and the face kit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {exposurePhase} from '../src/clock';
import {setLook} from '../src/engine/look';
import type {Pen} from '../src/engine/pen';
import {Shape} from '../src/engine/shape';
import {defineSet, type SceneWord, type Stage} from '../src/engine/stage';
import {defineArt, defineRig, type BaseParams, type Viseme} from '../src/engine/types';
import type {World, WorldOpts} from '../src/engine/world';
import {SHEET_PAD, fitDrawing, labelHeight, sheetCells, sheetGrid} from '../src/host/StorySheet';
import {
  PLAYER_CAPACITY,
  RENDER_CAPACITY,
  acquire,
  disposeAllStages,
  identityOf,
  missingFaces,
  mountCacheState,
  mountKey,
  mountStage,
  scenePhase,
  stageClock,
  wordsDigest,
  type Direct,
  type MountEnv,
  type MountOpts,
  type Mounted,
  type SceneClock,
} from '../src/host/mount';
import {VISEMES, brow, eye, mouth} from '../src/kit/face';
import {PROBE, probeClock, probeCrate, probeDirect, probeFigure, probeYard, sheetClock} from '../src/preview/probe';
import {FakeWorld, NEUTRAL_LOOK, quiet, useNeutralLook} from './helpers';

useNeutralLook();

// ================================================================ the sources

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

const listSources = (dir: string): string[] =>
  fs.readdirSync(dir, {withFileTypes: true}).flatMap((d) => (d.isDirectory() ? listSources(path.join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [path.join(dir, d.name)] : []));

/** Source text without block comments and without lines that are only a comment. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

const sources = listSources(srcDir).map((file) => {
  const text = fs.readFileSync(file, 'utf8');
  return {rel: path.relative(srcDir, file).split(path.sep).join('/'), text, code: code(text)};
});

/** Files whose code matches `re`, as paths relative to src/. */
const filesWith = (re: RegExp) => sources.filter((s) => re.test(s.code)).map((s) => s.rel).sort();

const importsOf = (text: string): string[] => [...text.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

test('the scan sees the whole package', () => {
  for (const f of ['scene.ts', 'art.ts', 'style.ts', 'fonts.ts', 'clock.ts', 'lipsync.ts', 'engine/stage.ts', 'engine/world.ts', 'engine/pen.ts', 'host/StoryScene.tsx', 'host/StorySheet.tsx', 'host/mount.ts', 'kit/face.ts']) {
    assert.ok(sources.some((s) => s.rel === f), `${f} is scanned`);
  }
});

test('no chance, no wall clock, no network and no stray canvas in the package', () => {
  assert.deepEqual(filesWith(/\bMath\s*\.\s*random\b/), [], 'Math.random');
  assert.deepEqual(filesWith(/\bnew\s+Date\b|\bDate\s*\.\s*now\b/), ['engine/log.ts'], 'the date is read only to stamp log lines');
  // Durations of work for the logs, the slice budget of card drawing and the font wait; never an input of a drawing.
  assert.deepEqual(filesWith(/\bperformance\s*\.\s*now\b/), ['engine/log.ts', 'engine/world.ts', 'fonts.ts', 'host/mount.ts'], 'performance.now');
  assert.deepEqual(filesWith(/\bfetch\s*\(|\bXMLHttpRequest\b/), [], 'network');
  assert.deepEqual(filesWith(/getContext\(\s*['"]2d['"]/), ['engine/canvas.ts'], 'every 2D canvas goes through engine/canvas.ts');
  assert.deepEqual(filesWith(/\bsetInterval\b/), [], 'setInterval');
  assert.deepEqual(filesWith(/\bsetTimeout\b/), ['fonts.ts'], 'the only timer polls the fonts');
  assert.deepEqual(filesWith(/\brequestAnimationFrame\b/), ['host/StoryScene.tsx'], 'only the live player slices work over animation frames');
  assert.deepEqual(filesWith(/\bcrypto\b|\blocalStorage\b|\bsessionStorage\b/), [], 'crypto and storage');
});

test('only the two bridges see the style and the math package', () => {
  const importers = (match: (spec: string) => boolean) => sources.filter((s) => importsOf(s.code).some(match)).map((s) => s.rel).sort();
  assert.deepEqual(importers((spec) => spec === 'channel-style'), ['style.ts']);
  assert.deepEqual(importers((spec) => spec.startsWith('@stack/')), ['fonts.ts']);
  // The style is handed to the look as its story group only, so no other group can leak into it.
  const style = sources.find((s) => s.rel === 'style.ts')!;
  assert.match(style.code, /lookFrom\(\{story: style\.story\}\)/);
  assert.match(style.code, /setLookSource\(/, 'the look is built on first use, not while modules load');
});

test('nothing of a show, of audio or of another renderer is imported', () => {
  for (const s of sources) {
    for (const spec of importsOf(s.code)) {
      assert.ok(!/(^|\/)(show|audio|usd)\//.test(spec), `${s.rel} imports ${spec}`);
      // Relative imports stay inside the package.
      if (spec.startsWith('.')) assert.ok(!path.relative(srcDir, path.resolve(srcDir, path.dirname(s.rel), spec)).startsWith('..'), `${s.rel} imports ${spec} from outside src/`);
    }
  }
});

test('the package never asks the runtime where a scene is: the scene hands its clock to the host', () => {
  // The render queue keys a story clip by its beat and its exposure phase only. It reads every
  // stack file that calls the runtime's scene hook as if it were project code, by this very rule
  // (lines that are only a comment do not count; everything else does).
  for (const s of sources) assert.doesNotMatch(s.text.replace(/^[ \t]*\/\/.*$/gm, ''), /\buseScene\s*\(/, `${s.rel} mentions a call of the scene hook`);
  // The scene's start is read in one place, and only to take its exposure phase.
  const readers = sources.filter((s) => /\bscene\s*\.\s*start\b/.test(s.code)).map((s) => s.rel);
  assert.deepEqual(readers, ['host/mount.ts']);
  const mount = sources.find((s) => s.rel === 'host/mount.ts')!;
  assert.equal([...mount.code.matchAll(/\bscene\s*\.\s*start\b/g)].length, 1);
  assert.match(mount.code, /exposurePhase\(Math\.round\(scene\.start \* fps\), fps, rate\)/);
});

// ================================================================ fixtures

const FPS = 60;
const RATE = NEUTRAL_LOOK.exposure.rate;
const HOLD = FPS / RATE;

const WORDS: SceneWord[] = [
  ['We', 6, 14],
  ['can', 14, 26],
  ['fold', 26, 48],
  ['it', 48, 56],
  ['twice', 70, 104],
  ['and', 130, 140],
  ['it', 140, 148],
  ['holds', 150, 186],
].map(([text, frame, endFrame]) => ({text: text as string, word: (text as string).toLowerCase(), frame: frame as number, endFrame: endFrame as number}));

const sceneOf = (o: Partial<SceneClock> = {}): SceneClock => ({
  id: 's04',
  fps: FPS,
  frames: 240,
  start: 0,
  words: WORDS,
  cue(phrase, opts = {}) {
    const want = phrase.toLowerCase().split(/\s+/).filter(Boolean);
    let seen = 0;
    for (let i = 0; i + want.length <= WORDS.length; i++) {
      if (want.every((w, k) => WORDS[i + k].word === w) && seen++ === (opts.nth ?? 0)) return (opts.end ? WORDS[i + want.length - 1].endFrame : WORDS[i].frame) + Math.round((opts.offset ?? 0) * FPS);
    }
    throw new Error(`cue "${phrase}" not found in beat 3`);
  },
  ...o,
});

type Params = BaseParams & {talk: number; arm: number};
const figure = defineRig<Params>({
  id: 'figure',
  desc: 'a plain figure',
  w: 40,
  h: 120,
  params: {mouth: 'X', blink: 0, look: [0, 0], talk: 0, arm: 0},
  poses: {reach: {arm: 60}, doubt: {blink: 0.4, arm: 20}},
  draw() {},
});
const flag = defineRig<{wave: number}>({id: 'flag', desc: 'a flag', w: 60, h: 90, params: {wave: 0}, draw() {}});
const box = defineArt({id: 'box', desc: 'a box', w: 50, h: 40, draw() {}});

let built = 0;
const table = defineSet({
  id: 'table',
  desc: 'a bare table top',
  build(w) {
    built++;
    w.add(box, {x: 0, z: -1, name: 'backdrop'});
  },
  marks: {left: [-1, 0, 0], right: [1.2, 0, -0.4]},
  cams: {wide: {pos: [0, 1.5, 8], look: [0, 1, 0], fov: 35}, close: {pos: [0, 1.4, 4], look: [0, 1.2, 0], fov: 30}},
});

/** A direction with speech, a pose on a word, a walk, a prop that moves on every frame, a cut and a camera move. */
const direct: Direct = (s: Stage) => {
  const a = s.actor('lead', figure, 'left');
  const b = s.actor('other', figure, 'right', {face: -1});
  const leaf = s.prop('leaf', box, [0.3, 2, 0.5], {smooth: true});
  s.say(a, 'we can fold it twice');
  s.say(b, 'and it holds');
  b.pose('doubt', s.cue('twice'), 0.3);
  a.walk('right', 2.4, 1.2);
  a.lookAt(b, 0.2);
  leaf.move({y: 0}, 0, 3.5, 'linear');
  s.cam('close', 1.5);
  s.cam('wide', 2.5, 1.2);
};

const optsOf = (o: Partial<MountOpts> = {}): MountOpts => ({set: table, direct, scene: sceneOf(), width: 960, height: 540, fps: FPS, frames: 300, quality: 'final', ...o});

type Trace = string[];
/** A drawing environment that records the order of its calls and hands out fake worlds. */
const envOf = (trace: Trace = [], o: {fonts?: () => Promise<void>} = {}): MountEnv & {worlds: FakeWorld[]} => {
  const worlds: FakeWorld[] = [];
  return {
    worlds,
    fontsReady: async (sceneId, timeoutMs) => {
      trace.push(`fonts:${sceneId}:${timeoutMs}`);
      await (o.fonts?.() ?? Promise.resolve());
    },
    createCanvas: () => {
      trace.push('canvas');
      return {style: {}, remove() {}} as unknown as HTMLCanvasElement;
    },
    createWorld: (_canvas: HTMLCanvasElement, w: WorldOpts) => {
      trace.push(`world:${w.sceneId}:${w.width}x${w.height}:${w.quality}`);
      const world = new FakeWorld();
      worlds.push(world);
      return world as unknown as World;
    },
  };
};

const fake = (m: Mounted) => m.world as unknown as FakeWorld;

/** What every frame of a mounted scene shows, in the order the frames are asked for. */
const showAll = (m: Mounted, frames: number[]): Map<number, string> => {
  const out = new Map<number, string>();
  for (const f of frames) {
    assert.equal(m.stage.renderFrame(f, Infinity), true);
    out.set(f, fake(m).shown as string);
  }
  return out;
};

const range = (n: number) => Array.from({length: n}, (_, i) => i);

// ================================================================ the clock and the key

test('the stage clock is the scene counted from its own first frame, plus the exposure phase', () => {
  const scene = sceneOf({start: 137 / FPS});
  const c = stageClock(scene, FPS, 300, RATE);
  assert.equal(c.id, 's04');
  assert.equal(c.fps, FPS);
  assert.equal(c.frames, 300, 'the stage draws the whole composition, handles included');
  assert.equal(c.beatFrames, 240);
  assert.equal(c.rate, RATE);
  assert.equal(c.phase, exposurePhase(137, FPS, RATE));
  assert.equal(c.phase, 137 % HOLD);
  assert.equal(c.words, scene.words);
  assert.equal(c.cue('fold'), 26);
  assert.equal(c.cue('it', {nth: 1}), 140);
  assert.throws(() => c.cue('unfold'), /cue "unfold" not found/);
  // Seconds that are not exact in binary still land on their frame.
  assert.equal(scenePhase(sceneOf({start: 0.1 + 0.2}), 10, 5), exposurePhase(3, 10, 5));
});

test('where a scene starts matters only through its phase', () => {
  const at = (frame: number) => sceneOf({start: frame / FPS});
  const strip = (c: ReturnType<typeof stageClock>) => ({...c, cue: undefined});
  // Whole exposures later: the same clock and the same stage.
  for (const later of [HOLD, 7 * HOLD, 1000 * HOLD]) {
    assert.deepEqual(strip(stageClock(at(137 + later), FPS, 300, RATE)), strip(stageClock(at(137), FPS, 300, RATE)));
    assert.equal(mountKey(optsOf({scene: at(137 + later)})), mountKey(optsOf({scene: at(137)})));
  }
  // One frame later: another phase, other drawings, another stage.
  assert.notEqual(stageClock(at(138), FPS, 300, RATE).phase, stageClock(at(137), FPS, 300, RATE).phase);
  assert.notEqual(mountKey(optsOf({scene: at(138)})), mountKey(optsOf({scene: at(137)})));
});

test('the mount key holds everything a stage depends on', () => {
  const base = mountKey(optsOf());
  assert.equal(mountKey(optsOf()), base, 'the same inputs give the same key');
  assert.equal(mountKey(optsOf({scene: sceneOf({words: WORDS.map((w) => ({...w}))})})), base, 'equal words in another array are the same words');
  const differs = (o: Partial<MountOpts>, what: string) => assert.notEqual(mountKey(optsOf(o)), base, what);
  differs({scene: sceneOf({id: 's05'})}, 'scene id');
  differs({width: 1920}, 'width');
  differs({height: 1080}, 'height');
  differs({frames: 301}, 'frames drawn');
  differs({scene: sceneOf({frames: 241})}, 'frames of the beat');
  differs({quality: 'preview'}, 'quality');
  differs({quality: 'draft'}, 'draft quality');
  assert.notEqual(mountKey(optsOf({quality: 'draft'})), mountKey(optsOf({quality: 'preview'})), 'a draft is not the live preview');
  differs({scene: sceneOf({words: WORDS.map((w, i) => (i === 2 ? {...w, endFrame: w.endFrame + 1} : w))})}, 'word timing');
  differs({scene: sceneOf({words: WORDS.map((w, i) => (i === 2 ? {...w, word: 'bend'} : w))})}, 'word spelling');
  differs({set: defineSet({...table})}, 'another set object (a hot reload)');
  differs({direct: (s) => direct(s)}, 'another direction (a hot reload)');
  assert.notEqual(mountKey(optsOf({fps: 30, scene: sceneOf({fps: 30})})), base, 'frame rate');
  // A new look is a new stage, even with the same values.
  setLook(NEUTRAL_LOOK);
  assert.notEqual(mountKey(optsOf()), base, 'look');
  assert.equal(wordsDigest(WORDS), wordsDigest(WORDS.map((w) => ({...w, text: w.text.toUpperCase()}))), 'the display text is not what a stage times by');
  assert.match(wordsDigest([]), /^[0-9a-f]{8}$/);
});

test('a direction that does nothing is one direction, however often it is written anew', () => {
  const keys = range(3).map(() => mountKey(optsOf({direct: () => {}})));
  assert.equal(new Set(keys).size, 1, 'an inline empty direction does not ask for a new stage on every render');
  assert.equal(mountKey(optsOf({direct: function () {}})), keys[0]);
  // A direction with a body is told apart by identity, also when its text is the same.
  const a = mountKey(optsOf({direct: (s) => void s.cam('wide', 0)}));
  const b = mountKey(optsOf({direct: (s) => void s.cam('wide', 0)}));
  assert.notEqual(a, b);
  assert.notEqual(a, keys[0]);
  const o = {};
  assert.equal(identityOf(o), identityOf(o));
  assert.notEqual(identityOf(o), identityOf({}));
});

// ================================================================ mounting

test('a mount waits for the fonts, then builds world, set, direction and densities in that order', async () => {
  const trace: Trace = [];
  const env = envOf(trace);
  const before = built;
  const seen: string[] = [];
  const o = optsOf({
    direct: (s) => {
      seen.push(`direct:${s.id}:${s.dur}:${s.beatDur}`);
      direct(s);
    },
  });
  const m = await quietAll(() => mountStage(o, env));
  assert.deepEqual(trace, ['fonts:s04:10000', 'canvas', 'world:s04:960x540:final']);
  assert.equal(built, before + 1, 'the set is built once');
  assert.deepEqual(seen, ['direct:s04:5:4'], 'the direction runs once, on a stage as long as the composition');
  assert.equal(m.key, mountKey(o));
  assert.equal(m.world, env.worlds[0] as unknown as World);
  assert.ok(fake(m).prepared.length > 0, 'texture densities are fixed from the cameras of the whole scene');
  assert.equal(fake(m).renders.length, 0, 'mounting draws nothing');
  assert.deepEqual(fake(m).cards.map((c) => c.name), ['backdrop', 'lead', 'other', 'leaf']);
  assert.equal(m.stage.frames(), 300);
});

test('a mount that fails gives its world back and says why', async () => {
  const lines: string[] = [];
  const saved = console.error;
  console.error = (l: string) => void lines.push(l);
  try {
    // The direction throws: the world exists and must be disposed.
    const env = envOf();
    await assert.rejects(
      quietAsync(() => mountStage(optsOf({direct: (s) => void s.cam('nowhere', 0)}), env)),
      /Story scene s04: unknown camera "nowhere" in set "table" \(cameras: wide, close\)\./,
    );
    assert.equal(env.worlds.length, 1);
    assert.equal(env.worlds[0].disposed, true);
    // The set throws.
    const env2 = envOf();
    const broken = defineSet({...table, id: 'broken', build: () => {
      throw new Error('no such card');
    }});
    await assert.rejects(quietAsync(() => mountStage(optsOf({set: broken}), env2)), /no such card/);
    assert.equal(env2.worlds[0].disposed, true);
    // The fonts never arrive: nothing was created, so nothing is disposed.
    const trace: Trace = [];
    const env3 = envOf(trace, {fonts: () => Promise.reject(new Error('Story scene s04: the fonts were not ready after 10 s.'))});
    await assert.rejects(quietAsync(() => mountStage(optsOf(), env3)), /the fonts were not ready after 10 s\./);
    assert.deepEqual(trace, ['fonts:s04:10000']);
    assert.equal(env3.worlds.length, 0);
  } finally {
    console.error = saved;
  }
  const failures = lines.map((l) => JSON.parse(l)).filter((e) => e.context === 'story:host' && e.message === 'stage failed to mount');
  assert.equal(failures.length, 3, 'every failed mount is logged once by the host');
  for (const e of failures) {
    assert.equal(e.level, 'error');
    assert.equal(e.sceneId, 's04');
    assert.ok(e.timestamp && e.error && e.stack);
  }
  assert.deepEqual(failures.map((e) => e.set), ['table', 'broken', 'table']);
});

/** Like `quiet`, for a promise: informational lines are swallowed, error lines stay with the caller. */
async function quietAsync<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {log: console.log, warn: console.warn};
  console.log = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

test('without its drawing environment the host says how it is meant to be loaded', async () => {
  // Nothing in this test file loads the public scene module, so no environment was installed.
  await assert.rejects(quietAll(() => mountStage(optsOf())), /Import StoryScene and StorySheet from @story\/scene\./);
});

async function quietAll<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {log: console.log, warn: console.warn, error: console.error};
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

// ================================================================ frame purity through a mount

test('the same frame number gives the same picture: twice, in any order, on any mount', async () => {
  const N = 300;
  const forward = showAll(await quietAll(() => mountStage(optsOf(), envOf())), range(N));
  // A second mount of the same scene, asked backwards.
  const backward = showAll(await quietAll(() => mountStage(optsOf(), envOf())), range(N).reverse());
  for (const f of range(N)) assert.equal(backward.get(f), forward.get(f), `frame ${f}`);
  // Random access, with frames asked for twice and far apart.
  const m = await quietAll(() => mountStage(optsOf(), envOf()));
  for (const f of [150, 3, 299, 150, 77, 78, 0, 299, 3, 150]) {
    assert.equal(m.stage.renderFrame(f, Infinity), true);
    assert.equal(fake(m).shown, forward.get(f), `frame ${f}`);
  }
  // The picture does change over the scene (this is not a comparison of constants).
  assert.ok(new Set(forward.values()).size > N / 3);
  // A frame outside the scene is its nearest frame, as a still asked past the end must be.
  assert.equal(m.stage.renderFrame(N + 50, Infinity), true);
  assert.equal(fake(m).shown, forward.get(N - 1));
});

test('mounting order does not matter: a scene draws the same whatever was mounted before it', async () => {
  const sceneA = optsOf();
  const sceneB = optsOf({scene: sceneOf({id: 's09', start: 613 / FPS}), direct: (s) => direct(s)});
  const frames = [0, 1, 4, 5, 37, 120, 121, 240, 299];
  const mountAndShow = async (o: MountOpts) => showAll(await quietAll(() => mountStage(o, envOf())), frames);
  const aFirst = {a: await mountAndShow(sceneA), b: await mountAndShow(sceneB)};
  const bFirst = {b: await mountAndShow(sceneB), a: await mountAndShow(sceneA)};
  for (const f of frames) {
    assert.equal(bFirst.a.get(f), aFirst.a.get(f), `first scene, frame ${f}`);
    assert.equal(bFirst.b.get(f), aFirst.b.get(f), `second scene, frame ${f}`);
  }
  // The two scenes are not the same picture: another id blinks differently, another start is another phase.
  assert.notEqual(aFirst.a.get(37), aFirst.b.get(37));
});

test('a scene moved by whole exposures keeps every frame; moved by one frame it changes drawings on other frames', async () => {
  const frames = range(60);
  const at = async (start: number) => showAll(await quietAll(() => mountStage(optsOf({scene: sceneOf({start: start / FPS})}), envOf())), frames);
  const home = await at(200);
  const moved = await at(200 + 12 * HOLD);
  for (const f of frames) assert.equal(moved.get(f), home.get(f), `frame ${f}`);
  const shifted = await at(201);
  assert.ok(frames.some((f) => shifted.get(f) !== home.get(f)));
});

test('in the live player a frame is whole only once its cards are drawn', async () => {
  const m = await quietAll(() => mountStage(optsOf({quality: 'preview'}), envOf()));
  fake(m).pendingEnsures = 3;
  assert.equal(m.stage.renderFrame(10, 24), false);
  assert.equal(m.stage.renderFrame(10, 24), false);
  assert.equal(fake(m).renders.length, 0, 'nothing is shown while cards are missing');
  assert.equal(m.stage.renderFrame(10, 24), true);
  assert.equal(fake(m).renders.length, 1);
});

// ================================================================ the cache

const mountedOf = (key: string): Mounted & {world: World} => ({key, canvas: {style: {}, remove() {}} as unknown as HTMLCanvasElement, world: new FakeWorld() as unknown as World, stage: null as unknown as Stage});

test('the cache: one stage per key, kept until the cache is over its capacity', async () => {
  quiet(() => disposeAllStages('test'));
  assert.equal(RENDER_CAPACITY, 1);
  assert.equal(PLAYER_CAPACITY, 2);
  let made = 0;
  const make = (key: string) => () => {
    made++;
    return Promise.resolve(mountedOf(key));
  };
  await quietAll(async () => {
    const a1 = acquire('a|1', make('a|1'), 2);
    const a2 = acquire('a|1', make('a|1'), 2);
    assert.equal(made, 1, 'two takers of one key share one mount');
    const ma = await a1.promise;
    assert.equal(await a2.promise, ma);
    assert.deepEqual(mountCacheState(), [{key: 'a|1', refs: 2, mounted: true}]);

    a1.release();
    a1.release();
    assert.deepEqual(mountCacheState(), [{key: 'a|1', refs: 1, mounted: true}], 'releasing twice counts once');
    a2.release();
    assert.deepEqual(mountCacheState(), [{key: 'a|1', refs: 0, mounted: true}], 'a stage nobody shows is kept for the next taker');
    assert.equal(fake(ma).disposed, false);

    const again = acquire('a|1', make('a|1'), 2);
    assert.equal(made, 1, 'the kept stage is reused');
    assert.equal(await again.promise, ma);
    again.release();

    // A second and a third scene: capacity two, so the one unused longest goes.
    const b = acquire('b|1', make('b|1'), 2);
    const mb = await b.promise;
    assert.equal(mountCacheState().length, 2);
    b.release();
    const c = acquire('c|1', make('c|1'), 2);
    const mc = await c.promise;
    assert.deepEqual(mountCacheState().map((e) => e.key), ['b|1', 'c|1']);
    assert.equal(fake(ma).disposed, true, 'the least recently used stage is disposed');
    assert.equal(fake(mb).disposed, false);

    // A stage on show is never disposed, even over capacity (two scenes meeting at a fade while rendering).
    const b2 = acquire('b|1', make('b|1'), 1);
    assert.deepEqual(mountCacheState().map((e) => [e.key, e.refs]), [['b|1', 1], ['c|1', 1]]);
    assert.equal(fake(mb).disposed, false);
    assert.equal(fake(mc).disposed, false);
    c.release();
    assert.deepEqual(mountCacheState().map((e) => e.key), ['b|1'], 'once released, the stage over capacity goes');
    assert.equal(fake(mc).disposed, true);
    b2.release();
    assert.equal(fake(mb).disposed, false, 'one stage stays within a capacity of one');
    disposeAllStages('test');
    assert.equal(fake(mb).disposed, true);
    assert.deepEqual(mountCacheState(), []);
  });
});

test('the cache: a failed mount is forgotten, and a mount dropped while building is disposed when it exists', async () => {
  quiet(() => disposeAllStages('test'));
  await quietAll(async () => {
    let tries = 0;
    const flaky = () => {
      tries++;
      return tries === 1 ? Promise.reject(new Error('first try fails')) : Promise.resolve(mountedOf('f|1'));
    };
    const first = acquire('f|1', flaky, 2);
    await assert.rejects(first.promise, /first try fails/);
    assert.deepEqual(mountCacheState(), [], 'a failed mount leaves the cache');
    first.release();
    const second = acquire('f|1', flaky, 2);
    assert.equal((await second.promise).key, 'f|1', 'the next taker tries again');
    second.release();
    // A mount that throws before it returns a promise fails the same way.
    const thrown = acquire('t|1', () => {
      throw new Error('thrown at once');
    }, 2);
    await assert.rejects(thrown.promise, /thrown at once/);
    thrown.release();

    // Dropped while still building.
    disposeAllStages('test');
    let finish: (m: Mounted) => void = () => {};
    const slow = acquire('s|1', () => new Promise<Mounted>((res) => (finish = res)), 1);
    slow.release();
    const other = acquire('o|1', () => Promise.resolve(mountedOf('o|1')), 1);
    assert.deepEqual(mountCacheState().map((e) => e.key), ['o|1'], 'the unfinished mount nobody waits for is dropped');
    const late = mountedOf('s|1');
    finish(late);
    await slow.promise;
    assert.equal(fake(late).disposed, true, 'it is disposed as soon as it exists');
    other.release();
    disposeAllStages('test');
  });
});

// ================================================================ fonts

test('a font counts as ready only when a loaded face of its family covers its weight', () => {
  const faces = [
    {family: 'Alpha Sans', status: 'loaded', weight: '600'},
    {family: '"Beta Serif"', status: 'loaded', weight: '200 800'},
    {family: 'Gamma', status: 'loading', weight: '400'},
    {family: 'Delta', status: 'loaded', weight: 'bold'},
  ];
  assert.deepEqual(missingFaces(faces, [{family: 'Alpha Sans', weight: 600}, {family: 'Beta Serif', weight: 500}, {family: 'Delta', weight: 700}]), []);
  assert.deepEqual(missingFaces(faces, [{family: 'Alpha Sans', weight: 400}]), ['Alpha Sans 400'], 'another weight of a loaded family is not loaded');
  assert.deepEqual(missingFaces(faces, [{family: 'Gamma', weight: 400}]), ['Gamma 400'], 'a face still loading is not ready');
  assert.deepEqual(missingFaces(faces, [{family: 'Epsilon', weight: 400}]), ['Epsilon 400'], 'a family nobody added yet is missing, not ready');
  assert.deepEqual(missingFaces([], [{family: 'sans-serif', weight: 600}, {family: 'monospace', weight: 400}]), [], 'generic families need no face');
  assert.deepEqual(missingFaces(new Set(faces), [{family: 'Beta Serif', weight: 900}]), ['Beta Serif 900']);
});

// ================================================================ the sheet

test('a sheet shows the art, then each rig as the mode asks', () => {
  const labels = (mode: 'art' | 'poses' | 'visemes') => sheetCells([figure, flag], [box], mode).map((c) => c.label);
  assert.deepEqual(labels('art'), ['box', 'figure', 'flag']);
  assert.deepEqual(labels('poses'), ['box', 'figure · rest', 'figure · reach', 'figure · doubt', 'flag · rest']);
  assert.deepEqual(labels('visemes'), ['box', ...['X', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((v) => `figure · ${v}`), 'flag'], 'a rig without a mouth appears once');
  const poses = sheetCells([figure], [], 'poses');
  assert.deepEqual(poses[0].params, figure.params);
  assert.deepEqual(poses[2].params, {mouth: 'X', blink: 0.4, look: [0, 0], talk: 0, arm: 20}, 'a pose is the rest pose with its own values on top');
  assert.notEqual(poses[0].params?.look, figure.params.look, 'a cell never shares a list with the rig');
  assert.deepEqual(sheetCells([figure], [], 'visemes').map((c) => c.params?.mouth), [...VISEMES]);
  assert.equal(sheetCells([], [box], 'poses')[0].params, null);
  assert.deepEqual(sheetCells([], [], 'art'), []);
});

test('the sheet grid: equal cells, columns chosen for the sheet proportions, drawings fitted with padding', () => {
  assert.deepEqual(sheetGrid(1, 1920, 1080), {cols: 1, rows: 1, cellW: 1920, cellH: 1080});
  assert.deepEqual(sheetGrid(9, 1920, 1080), {cols: 4, rows: 3, cellW: 480, cellH: 360});
  assert.deepEqual(sheetGrid(9, 1080, 1920), {cols: 3, rows: 3, cellW: 360, cellH: 640});
  assert.deepEqual(sheetGrid(0, 1920, 1080), {cols: 1, rows: 1, cellW: 1920, cellH: 1080});
  for (const n of range(40).map((i) => i + 1)) {
    const g = sheetGrid(n, 1920, 1080);
    assert.ok(g.cols * g.rows >= n, `${n} cells fit`);
    assert.ok(g.cols * (g.rows - 1) < n, `${n} cells leave no empty row`);
  }
  // A tall drawing is bound by the height, a wide one by the width; both keep the padding free.
  const tall = fitDrawing(40, 120, 480, 320);
  assert.ok(Math.abs(120 * tall.ppc - 320 * (1 - 2 * SHEET_PAD)) < 1e-9);
  assert.ok(Math.abs(tall.x - (480 - 40 * tall.ppc) / 2) < 1e-9);
  assert.ok(Math.abs(tall.y - 320 * SHEET_PAD) < 1e-9);
  const wide = fitDrawing(400, 50, 480, 320);
  assert.ok(Math.abs(400 * wide.ppc - 480 * (1 - 2 * SHEET_PAD)) < 1e-9);
  assert.ok(Math.abs(wide.x - 480 * SHEET_PAD) < 1e-9);
  assert.equal(labelHeight(50), 14);
  assert.equal(labelHeight(360), 36);
  assert.equal(labelHeight(2000), 44);
});

// ================================================================ the face kit

type Call = {op: string; box?: string; color?: string; width?: number};
/** A pen that records what it is asked to draw. */
const recorder = (): {g: Pen; calls: Call[]} => {
  const calls: Call[] = [];
  const boxOf = (s: Shape | [number, number][]) => {
    const b = (Array.isArray(s) ? new Shape([s], false) : s).bbox();
    return [b.x0, b.y0, b.x1, b.y1].map((v) => v.toFixed(3)).join(',');
  };
  const g = {
    piece: (s: Shape, color: string) => void calls.push({op: 'piece', box: boxOf(s), color}),
    line: (s: Shape | [number, number][], color: string, width: number) => void calls.push({op: 'line', box: boxOf(s), color, width}),
    clip: (s: Shape, fn: () => void) => {
      calls.push({op: 'clip', box: boxOf(s)});
      fn();
    },
  };
  return {g: g as unknown as Pen, calls};
};

const drawn = (fn: (g: Pen) => void): Call[] => {
  const r = recorder();
  fn(r.g);
  return r.calls;
};

test('the face kit draws nine distinct mouths in the colours of the style', () => {
  assert.deepEqual([...VISEMES], ['X', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  const face = NEUTRAL_LOOK.face;
  const shapes = new Map(VISEMES.map((v) => [v, drawn((g) => mouth(g, [0, -20], 16, v))]));
  assert.equal(new Set([...shapes.values()].map((c) => JSON.stringify(c))).size, 9, 'every shape is its own drawing');
  for (const v of ['X', 'A'] as Viseme[]) {
    assert.deepEqual(shapes.get(v)!.map((c) => c.op), ['line'], `${v} is a closed mouth: one line`);
    assert.equal(shapes.get(v)![0].color, face.ink);
  }
  assert.ok(shapes.get('A')![0].width! > shapes.get('X')![0].width!, 'pressed lips are a heavier line');
  const colours = new Set<string>();
  for (const v of ['B', 'C', 'D', 'E', 'F', 'G', 'H'] as Viseme[]) {
    const calls = shapes.get(v)!;
    assert.equal(calls[0].op, 'piece');
    assert.equal(calls[0].color, face.mouth, `${v} opens onto the inside of the mouth`);
    assert.equal(calls[calls.length - 1].op, 'line');
    for (const c of calls) if (c.color) colours.add(c.color);
  }
  assert.deepEqual([...colours].sort(), [...new Set([face.ink, face.mouth, face.teeth, face.tongue])].sort(), 'no colour of its own');
  const height = (calls: Call[]) => {
    const [, y0, , y1] = calls[0].box!.split(',').map(Number);
    return y1 - y0;
  };
  assert.ok(height(shapes.get('D')!) > height(shapes.get('C')!) && height(shapes.get('C')!) > height(shapes.get('B')!), 'D opens wider than C, C wider than B');
  assert.ok(height(drawn((g) => mouth(g, [0, -20], 16, 'D', {talk: 0}))) < height(shapes.get('D')!), 'talk scales how far a shape opens');
  assert.deepEqual(drawn((g) => mouth(g, [0, -20], 16, 'D', {talk: 1})), shapes.get('D'), 'fully talking is the default');
  assert.deepEqual(drawn((g) => mouth(g, [0, -20], 16, 'E')), shapes.get('E'), 'the same call draws the same mouth');
});

test('the face kit: eyes follow look and blink, brows tilt and lift', () => {
  const face = NEUTRAL_LOOK.face;
  const open = drawn((g) => eye(g, [0, -40], 10, {blink: 0, look: [0, 0]}));
  assert.deepEqual(open.map((c) => c.op), ['piece', 'clip', 'piece', 'piece'], 'white, then pupil and its speck inside the white');
  assert.equal(open[0].color, face.white);
  assert.equal(open[2].color, face.ink);
  const shut = drawn((g) => eye(g, [0, -40], 10, {blink: 1, look: [0, 0]}, {lid: '#abcdef'}));
  assert.deepEqual(shut.map((c) => c.op), ['piece', 'clip', 'piece', 'piece', 'piece', 'line'], 'a lid and its edge close over the eye');
  assert.equal(shut[4].color, '#abcdef');
  const pupilX = (calls: Call[]) => {
    const [x0, , x1] = calls[2].box!.split(',').map(Number);
    return (x0 + x1) / 2;
  };
  const right = drawn((g) => eye(g, [0, -40], 10, {blink: 0, look: [1, 0]}));
  const left = drawn((g) => eye(g, [0, -40], 10, {blink: 0, look: [-1, 0]}));
  assert.ok(pupilX(right) > pupilX(open) && pupilX(open) > pupilX(left));
  assert.deepEqual(drawn((g) => eye(g, [0, -40], 10, {blink: 0, look: [9, 0]})), right, 'look is held to -1…1');
  const flat = drawn((g) => brow(g, [0, -50], 12));
  assert.deepEqual(flat.map((c) => [c.op, c.color]), [['piece', face.ink]]);
  assert.notDeepEqual(drawn((g) => brow(g, [0, -50], 12, {tilt: 20})), flat);
  const lifted = drawn((g) => brow(g, [0, -50], 12, {lift: 3}));
  assert.ok(Number(lifted[0].box!.split(',')[1]) < Number(flat[0].box!.split(',')[1]), 'lift raises the brow (y points down)');
});

// ================================================================ the preview sample

/** A pen that runs every nested drawing and records each call with its arguments. */
const tracingPen = (): {g: Pen; calls: string[]} => {
  const calls: string[] = [];
  const show = (v: unknown): string => (v instanceof Shape ? `shape(${Object.values(v.bbox()).map((n) => (n as number).toFixed(2)).join(',')})` : typeof v === 'function' ? 'fn' : JSON.stringify(v));
  const g: Pen = new Proxy({} as Pen, {
    get(_target, name: string) {
      if (name === 't') return 1.25;
      if (name === 'flipped') return false;
      if (name === 'sway') return (seed: string) => (calls.push(`sway(${seed})`), 0.25);
      return (...args: unknown[]) => {
        calls.push(`${name}(${args.map(show).join(', ')})`);
        for (const a of args) if (typeof a === 'function') (a as () => void)();
        return g;
      };
    },
  });
  return {g, calls};
};

const HOLD_TICK = {t: 1.25, now: 1.25, frame: 75, hold: 15, fps: 60};

test('the preview sample is three valid assets that draw with the pen and the swatches of the style only', () => {
  // Ids are words an asset file could be named by; descriptions say what each shows.
  for (const a of [probeCrate, probeFigure, probeYard]) {
    assert.match(a.id, /^[a-z][a-zA-Z0-9]{0,31}$/);
    assert.ok(a.desc.trim().length > 20, a.id);
  }
  const swatches = new Set<string>(NEUTRAL_LOOK.swatches);
  const colours = (calls: string[]) => calls.flatMap((c) => c.match(/"(#[0-9a-f]{6}|rgba?\([^"]*\))"/gi) ?? []).map((c) => c.slice(1, -1));

  const crate = tracingPen();
  probeCrate.draw(crate.g);
  assert.ok(crate.calls.filter((c) => c.startsWith('piece(')).length >= 5);
  assert.ok(crate.calls.some((c) => c.startsWith('text("STORY"')), 'the sample shows lettering, so the fonts of the style are part of the picture');
  assert.ok(colours(crate.calls).length > 0);

  // The rig draws all nine mouth shapes and both poses, each a different drawing.
  const drawing = (params: object) => {
    const pen = tracingPen();
    probeFigure.draw(pen.g, {...probeFigure.params, ...params}, HOLD_TICK);
    return pen.calls;
  };
  const rest = drawing({});
  assert.deepEqual(drawing({}), rest, 'the same parameters and tick give the same drawing');
  assert.equal(new Set(VISEMES.map((mouthShape) => drawing({mouth: mouthShape}).join('\n'))).size, 9);
  assert.deepEqual(Object.keys(probeFigure.poses ?? {}), ['wave', 'lean']);
  for (const pose of Object.values(probeFigure.poses ?? {})) assert.notDeepEqual(drawing(pose), rest);
  assert.notDeepEqual(drawing({blink: 1}), rest);
  assert.notDeepEqual(drawing({look: [1, 0]}), rest);
  const pieces = rest.filter((c) => c.startsWith('piece(')).length;
  assert.ok(pieces >= 12 && pieces <= 40, `a rig stays within its budget of pieces (${pieces})`);
  // Large pieces take the swatches as they are; nothing in the sample or the face kit
  // writes a colour of its own.
  assert.ok(colours([...rest, ...crate.calls]).filter((c) => swatches.has(c)).length >= 6);
  for (const s of sources.filter((x) => x.rel.startsWith('preview/') || x.rel.startsWith('kit/'))) {
    assert.doesNotMatch(s.code, /['"`]\s*(#[0-9a-fA-F]{3,8}\b|(rgba?|hsla?)\()/, `${s.rel} writes a colour by hand`);
  }
});

test('the preview set: a ground, three layers of depth, two marks and two cameras', async () => {
  assert.deepEqual(Object.keys(probeYard.marks), ['left', 'right']);
  assert.deepEqual(Object.keys(probeYard.cams), ['wide', 'close']);
  for (const cam of Object.values(probeYard.cams)) {
    assert.ok(cam.fov >= 18 && cam.fov <= 50);
    // The view stays within 30 degrees of straight ahead.
    const [dx, dy, dz] = cam.look.map((v, i) => v - cam.pos[i]);
    assert.ok(dz < 0 && (Math.acos(-dz / Math.hypot(dx, dy, dz)) * 180) / Math.PI < 30);
  }
  const m = await quietAll(() => mountStage({set: probeYard, direct: probeDirect, scene: probeClock, width: PROBE.width, height: PROBE.height, fps: PROBE.fps, frames: PROBE.frames, quality: 'final'}, envOf()));
  const cards = fake(m).cards;
  assert.deepEqual(cards.map((c) => c.name), ['ground', 'hills', 'wall', 'post', 'figure', 'crate']);
  const z = (name: string) => cards.find((c) => c.name === name)!.opts.z;
  assert.equal(cards[0].opts.pitch, -90, 'the ground lies flat');
  assert.ok(z('hills') < z('wall') && z('wall') < z('figure') && z('figure') < z('post'), 'far, behind the action, the action, in front of it');
  for (const card of cards) for (const piece of card.source.kind === 'art' ? [card.source] : []) assert.ok(piece.w <= 600 && piece.h <= 600, `${piece.id} fits one sheet`);
});

test('the preview scene is what the golden frames assume: held drawings, a resting camera, any frame at any time', async () => {
  assert.equal(probeClock.cue('story'), 114);
  assert.equal(probeClock.cue('speaks', {end: true}), 186);
  assert.throws(() => probeClock.cue('scissors'), /cue "scissors" not found in beat 0/);
  assert.throws(() => sheetClock.cue('story'), /not found/);
  const mount = () => quietAll(() => mountStage({set: probeYard, direct: probeDirect, scene: probeClock, width: 960, height: 540, fps: PROBE.fps, frames: PROBE.frames, quality: 'final'}, envOf()));
  const m = await mount();
  const all = showAll(m, range(PROBE.frames));
  const hold = PROBE.fps / NEUTRAL_LOOK.exposure.rate;
  assert.equal(hold, 5, 'the neutral style holds a drawing for five frames');
  assert.equal(all.get(30), all.get(32), 'frames of one exposure are one picture while the camera rests');
  assert.notEqual(all.get(30), all.get(36), 'the next exposure is another drawing');
  // The mouth moves while the sentence is spoken and is at rest before and after it.
  const mouthAt = (frame: number) => (m.stage.renderFrame(frame, Infinity), (fake(m).cards.find((c) => c.name === 'figure')!.params as {mouth: string}).mouth);
  assert.equal(mouthAt(20), 'X');
  assert.ok(new Set(range(130).map((i) => mouthAt(60 + i))).size >= 4, 'several mouth shapes over the sentence');
  assert.equal(mouthAt(260), 'X');
  // The camera travels only at the end: every frame of the move is its own picture.
  assert.equal(new Set(range(60).map((i) => all.get(196 + i))).size, 60);
  // A second mount asked for one frame gives the picture the first gave in sequence.
  const other = await mount();
  assert.equal(other.stage.renderFrame(150, Infinity), true);
  assert.equal(fake(other).shown, all.get(150));
});

