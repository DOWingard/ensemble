// The stage that fills a video with sound effects: one sound-designer turn per scene with only the
// sound tools, its sounds placed through the audio ops and kept in the project's audio, nothing
// left anywhere else after success, failure or a stop, stopped with the build, never holding the
// renders, and a scene not designed again while its sounds are there and its inputs unchanged.
// The designer is a stand-in that calls the real tools through its launch (the Python engine is
// the stand-in interpreter); no agent, render or browser runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {ServerEvent} from '../shared/types';

process.env.STUDIO_LOG_LEVEL ??= 'error';
const {sfxSandbox} = await import('./helpers/sfx-sandbox');
const box = await sfxSandbox('sstage');
const stage = await import('../server/build/sound');
const {readMemo, updateMemo} = await import('../server/build/scaffold');
const {loadProject, updateProject} = await import('../server/projects/store');
const {sfxDeps} = box;

test.after(() => box.cleanup());

test('a run that passes no runner of its own starts no agent under the test runner', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'run by the test runner');
  assert.equal(process.env.STUDIO_CLAUDE_BIN, undefined);
  await assert.rejects(stage.soundDeps.run({label: 'probe', cwd: box.tmpRoot, prompt: 'x'} as ClaudeRunOptions), /no agent is started under the test runner/);
});

// ---------------------------------------------------------------- stand-ins

const events: ServerEvent[] = [];
const notes: string[] = [];
let building = false;
let revoicing = false;
stage.soundDeps.broadcast = (_id, e) => void events.push(e);
stage.soundDeps.postNote = async (_id, text) => void notes.push(text);
stage.soundDeps.isBuilding = async () => building;
stage.soundDeps.revoiceActive = () => revoicing;

type Seen = {opts: ClaudeRunOptions; token: string; scope: unknown; role: string};
const seen: Seen[] = [];
const launchOf = (opts: ClaudeRunOptions) => box.launchMod.launchOf(opts.env!.ENSEMBLE_MCP_TOKEN!)!;
const ok = (text = 'SOUND: 1 cues'): ClaudeResult => ({type: 'result', ok: true, sessionId: '', text, durationMs: 1, costUsd: 0.02});

/** A designer that renders one sound and places it near the start of its window; `then` decides
 * how the turn ends. */
const designer =
  (then: (opts: ClaudeRunOptions) => Promise<ClaudeResult> = async () => ok()) =>
  async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
    const launch = launchOf(opts);
    seen.push({opts, token: opts.env!.ENSEMBLE_MCP_TOKEN!, scope: launch.scope, role: launch.role});
    const from = launch.scope.window!.from;
    // A seed of its own per scene: equal sounds would be stored once.
    const rendered = await box.call({launch} as never, 'sfx_render', box.renderArgs({seed: 7 + Math.round(from * 100) + seen.length * 1000}));
    assert.ok(rendered.ok, JSON.stringify(rendered));
    const placed = await box.call({launch} as never, 'sfx_place', {draft: rendered.result.draft, channel: 'auto', at: from + 0.3});
    assert.ok(placed.ok, JSON.stringify(placed));
    return then(opts);
  };
const silentDesigner = async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
  seen.push({opts, token: opts.env!.ENSEMBLE_MCP_TOKEN!, scope: launchOf(opts).scope, role: launchOf(opts).role});
  return ok('SOUND: none — dense narration');
};

const clipsOf = async (id: string) => (await sfxDeps.audio.readMix(id)).channels.slice(1).flatMap((c) => c.clips);
const samplesOf = async (id: string) => (await sfxDeps.audio.listAudio(id)).samples.map((s) => s.id);

/** Every file of the project outside its audio store (audio/ and .studio/audio/), and of the
 * private temporary folder. */
const outside = (dir: string) => ({
  project: box.filesUnder(dir).filter((f) => !f.startsWith(`audio${path.sep}`) && !f.startsWith(path.join('.studio', 'audio') + path.sep)),
  tmp: box.filesUnder(box.tmpRoot),
});
/** A project whose stage record exists already, so a run adds no file outside the audio store. */
const project = async () => {
  const p = box.makeProject();
  await updateMemo(p.dir, () => undefined);
  return p;
};

// ---------------------------------------------------------------- beds, budget, window

test('beds follow the places: one per stretch, reused by a later stretch of the same place, none without a place', () => {
  const s = (id: string, from: number, to: number, place: string | null) => ({id, from, to, place});
  const scenes = [s('s01', 0, 10, 'shop'), s('s02', 10, 20, 'shop'), s('s03', 20, 30, null), s('s04', 30, 40, 'shop'), s('s05', 40, 50, 'street')];
  const {plans, head, prior} = stage.planBeds(scenes, 50);
  assert.deepEqual(plans[0], {plan: 'lay', place: 'shop', window: {from: 0, to: 21}, reuse: null});
  assert.deepEqual(plans[1], {plan: 'covered', place: 'shop', by: 's01'});
  assert.deepEqual(plans[2], {plan: 'none'});
  assert.deepEqual(plans[3], {plan: 'lay', place: 'shop', window: {from: 29.5, to: 41}, reuse: {fromScene: 's01'}});
  assert.deepEqual(plans[4], {plan: 'lay', place: 'street', window: {from: 39.5, to: 50}, reuse: null});
  assert.deepEqual(head, [0, 0, 2, 3, 4]);
  assert.deepEqual(prior, [null, null, null, 0, null], 'the later stretch waits for the first bed of its place');
  // A stretch longer than the longest bed starts again.
  const long = stage.planBeds([s('s01', 0, 100, 'hall'), s('s02', 100, 180, 'hall')], 180);
  assert.equal(long.plans[1].plan, 'lay');
  assert.deepEqual(long.plans[1].reuse, {fromScene: 's01'});

  assert.equal(stage.sceneBudget(10, 0, false), 2);
  assert.equal(stage.sceneBudget(0, 10, true), 6);
  assert.equal(stage.sceneBudget(60, 60, true), 8, 'never more than eight');
  assert.deepEqual(stage.sceneWindow({from: 4, to: 8}, {plan: 'none'}, 8), {from: 3.75, to: 8});
  assert.deepEqual(stage.sceneWindow({from: 4, to: 8}, {plan: 'lay', place: 'p', window: {from: 3.5, to: 30}}, 40), {from: 3.5, to: 30});
});

// ---------------------------------------------------------------- a run

test('each scene gets one turn with only the sound tools; its sounds go through the audio ops into the project audio, and nothing is left elsewhere', async () => {
  const {id, dir} = await project();
  seen.length = 0;
  events.length = 0;
  notes.length = 0;
  const writes: string[] = [];
  const realAudio = {...sfxDeps.audio};
  for (const k of ['applyMixOps', 'placeClip', 'updateClip', 'removeClip', 'addChannel', 'importSample', 'deleteSample'] as const) {
    (sfxDeps.audio as Record<string, unknown>)[k] = (...a: unknown[]) => {
      writes.push(k);
      return (realAudio[k] as (...x: unknown[]) => unknown)(...a);
    };
  }
  const undo0 = (await sfxDeps.audio.listAudio(id)).undo;
  const before = outside(dir);
  try {
    const out = await stage.startSound(id, {origin: 'manual', run: designer()});
    assert.deepEqual(out, {total: 2});
    assert.equal(stage.isSoundRunning(id), true);
    await stage.soundSettled(id);
  } finally {
    Object.assign(sfxDeps.audio, realAudio);
  }
  assert.equal(stage.isSoundRunning(id), false);

  // Each turn: the sound designer's launch, the sound tools by name and nothing else.
  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.role, 'soundDesigner');
    assert.equal(s.opts.tools, '', 'no built-in tool');
    assert.deepEqual(s.opts.allowedTools, ['sfx_engines', 'sfx_context', 'sfx_render', 'sfx_keep', 'sfx_place', 'sfx_change', 'sfx_remove', 'sfx_list'].map((t) => `mcp__ensemble__${t}`));
    assert.deepEqual(Object.keys(s.opts.mcpServers ?? {}), ['ensemble']);
    assert.equal(s.opts.noSessionPersistence, true, 'the CLI keeps no transcript');
    assert.equal(s.opts.permissionMode, 'dontAsk');
    assert.match(s.opts.appendSystemPrompt ?? '', /^# Sound designer\n[\s\S]*## The ten rules[\s\S]*### python \(numpy, scipy, pedalboard\)/);
    assert.equal(box.launchMod.launchOf(s.token), undefined, 'its tools stopped working when the turn ended');
  }
  assert.match(seen[0].opts.prompt, /^Scene s01 "The shop": project 0\.00–4\.00 s/);
  assert.deepEqual((seen[0].scope as {ownOnly: boolean; sceneId: string}).ownOnly, true);

  // The sounds are in the mix, placed by the audio ops: each placement is an undo step of the mix.
  const clips = await clipsOf(id);
  assert.equal(clips.length, 2);
  assert.ok(writes.some((w) => w === 'applyMixOps' || w === 'placeClip'), 'placed through the audio ops');
  assert.ok((await sfxDeps.audio.listAudio(id)).undo >= undo0 + 2, 'every placement is an undo step');
  assert.equal((await samplesOf(id)).length, 2, 'their samples are in the project audio');

  const memo = readMemo(dir).sound!;
  assert.deepEqual(Object.keys(memo).sort(), ['s01', 's02']);
  assert.equal(memo.s01.state, 'done');
  assert.equal(memo.s01.note, 'SOUND: 1 cues');
  assert.deepEqual([...memo.s01.clips, ...memo.s02.clips].sort(), clips.map((k) => k.id).sort());

  const p = await loadProject(id);
  assert.equal(p.build.sound?.state, 'done');
  assert.equal(p.build.sound?.placed, 2);
  assert.deepEqual(events.map((e) => e.type).filter((t) => t !== 'build'), [], 'no turn event: the renders were never held');
  assert.deepEqual(notes, ['Sound effects: 2 sounds in 2 scenes; 0 scenes left without sounds. Ask me to change any of them, or right-click a sound.']);
  assert.deepEqual(outside(dir), before, 'nothing outside the project audio, nothing in the temporary folder');
});

test('a scene is not designed again while its inputs are unchanged and its sounds are there; replace and a lost sound redo it', async () => {
  const {id, dir} = await project();
  await stage.startSound(id, {origin: 'manual', run: designer()});
  await stage.soundSettled(id);
  const first = (await clipsOf(id)).map((k) => k.id).sort();
  seen.length = 0;
  assert.deepEqual(await stage.startSound(id, {origin: 'manual', run: designer()}), {total: 0});
  await stage.soundSettled(id);
  assert.equal(seen.length, 0, 'no turn');

  // The creator removed the sound of s01 (or discarded the run): s01 is designed again, s02 not.
  await sfxDeps.audio.removeClip(id, readMemo(dir).sound!.s01.clips[0] as never, {by: 'user', trace: 't'});
  assert.deepEqual(await stage.startSound(id, {origin: 'manual', run: designer()}), {total: 1});
  await stage.soundSettled(id);
  assert.equal(seen.length, 1);

  // Replace: both scenes again, the earlier sounds go and only the new ones stay.
  const beforeReplace = (await clipsOf(id)).map((k) => k.id);
  assert.deepEqual(await stage.startSound(id, {origin: 'manual', replace: true, run: designer()}), {total: 2});
  await stage.soundSettled(id);
  const now = (await clipsOf(id)).map((k) => k.id);
  assert.equal(now.length, 2);
  assert.equal(now.filter((k) => beforeReplace.includes(k) || first.includes(k)).length, 0, 'none of the earlier sounds is left');
  assert.equal((await samplesOf(id)).length, 2, 'their samples went with them');
});

test('a scene the designer leaves silent is recorded as silent and kept so', async () => {
  const {id, dir} = await project();
  await stage.startSound(id, {origin: 'manual', scenes: ['s02'], run: silentDesigner});
  await stage.soundSettled(id);
  assert.equal(readMemo(dir).sound!.s02.silent, true);
  assert.equal((await loadProject(id)).build.sound?.silent, 1);
  assert.deepEqual(await stage.startSound(id, {origin: 'manual', scenes: ['s02'], run: silentDesigner}), {total: 0});
  await stage.soundSettled(id);
});

test('a failing turn is tried once more and then the scene is left without sounds; nothing it made stays', async () => {
  const {id, dir} = await project();
  const before = outside(dir);
  seen.length = 0;
  await stage.startSound(id, {origin: 'manual', scenes: ['s01'], run: designer(async () => ({...ok(''), ok: false, error: 'the agent gave up'}))});
  await stage.soundSettled(id);
  assert.equal(seen.length, 2, 'two attempts');
  assert.deepEqual(await clipsOf(id), []);
  assert.deepEqual(await samplesOf(id), [], 'the samples it stored are gone from the audio list');
  assert.equal(readMemo(dir).sound!.s01.state, 'failed');
  assert.equal(readMemo(dir).sound!.s01.error, 'the agent gave up');
  const p = await loadProject(id);
  assert.deepEqual(p.build.sound?.failed, ['s01']);
  assert.equal(p.build.sound?.state, 'done');
  assert.deepEqual(outside(dir), before);

  // A runner that throws is a failure too.
  await stage.startSound(id, {origin: 'manual', scenes: ['s02'], run: designer(async () => Promise.reject(new Error('no result')))});
  await stage.soundSettled(id);
  assert.equal(readMemo(dir).sound!.s02.state, 'failed');
  assert.deepEqual(await clipsOf(id), []);
  assert.deepEqual(outside(dir), before);
});

/** A designer that places a sound and then works until it is stopped. */
const stoppable = () => {
  let placed!: () => void;
  const ready = new Promise<void>((r) => (placed = r));
  const run = designer(
    (opts) =>
      new Promise<ClaudeResult>((_resolve, reject) => {
        placed();
        const stop = () => reject(Object.assign(new Error('aborted'), {kind: 'aborted'}));
        if (opts.signal?.aborted) stop();
        else opts.signal?.addEventListener('abort', stop, {once: true});
      }),
  );
  return {run, ready};
};

test('a stopped stage removes the half-made sounds of the scene in progress and leaves nothing elsewhere', async () => {
  const {id, dir} = await project();
  const before = outside(dir);
  const {run, ready} = stoppable();
  seen.length = 0;
  await stage.startSound(id, {origin: 'manual', scenes: ['s01'], run});
  await ready;
  assert.equal((await clipsOf(id)).length, 1, 'a sound is in the mix while the turn works');
  assert.equal(await stage.cancelSound(id, 'stopped by the creator'), true);
  assert.equal(stage.isSoundRunning(id), false);
  assert.deepEqual(await clipsOf(id), []);
  assert.deepEqual(await samplesOf(id), []);
  assert.equal(readMemo(dir).sound?.s01, undefined, 'the scene is not recorded: a later run does it');
  assert.equal((await loadProject(id)).build.sound?.state, 'stopped');
  assert.equal(box.launchMod.launchOf(seen[0].token), undefined);
  assert.deepEqual(outside(dir), before);
  assert.equal(await stage.cancelSound(id, 'again'), false, 'nothing to stop');
});

test('the stage stops with the build, and starts once per build', async () => {
  const {id, dir} = await project();
  const {run, ready} = stoppable();
  const before = outside(dir);
  const ctx = {projectId: id, dir, trace: 'build-test1', run};
  await updateProject(id, (p) => {
    p.fillAudioFx = true;
  });
  seen.length = 0;
  stage.startBuildSound(ctx);
  stage.startBuildSound(ctx);
  await ready;
  assert.equal(stage.isSoundRunning(id), true);
  const {cancelBuild} = await import('../server/build/pipeline');
  assert.equal(await cancelBuild(id), true, 'cancelling the build stopped the sound stage');
  assert.equal(stage.isSoundRunning(id), false);
  const scenes = seen.map((x) => (x.scope as {sceneId: string}).sceneId);
  assert.equal(new Set(scenes).size, scenes.length, 'started once for the build: no scene had two turns');
  assert.deepEqual(await clipsOf(id), []);
  assert.equal((await loadProject(id)).build.sound?.state, 'stopped');
  assert.deepEqual(outside(dir).tmp, before.tmp);
});

test('the build\'s last step waits for the stage with the renders free, and says so', async () => {
  const {id} = await project();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  events.length = 0;
  await stage.startSound(id, {origin: 'build', scenes: ['s01'], run: designer(async () => (await gate, ok()))});
  const held = stage.holdForSound(id);
  for (let i = 0; i < 100 && !(await loadProject(id)).build.sound?.holdingBuild; i++) await new Promise((r) => setTimeout(r, 10));
  const waiting = await loadProject(id);
  assert.equal(waiting.build.sound?.holdingBuild, true);
  assert.equal(waiting.build.detail, 'Adding sound effects (0 of 1) — the scenes are rendering');
  release();
  await held;
  const after = await loadProject(id);
  assert.equal(after.build.sound?.state, 'done');
  assert.equal(after.build.sound?.holdingBuild, undefined);
  assert.deepEqual(events.map((e) => e.type).filter((t) => t !== 'build'), []);
});

test('the stage refuses to start while it runs, while a revoice or a build runs, without timings or engines', async () => {
  const {id} = await project();
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return (e as {code?: string}).code ?? String(e);
    }
  };
  revoicing = true;
  try {
    assert.equal(await code(stage.startSound(id, {origin: 'manual'})), 'revoice-running');
  } finally {
    revoicing = false;
  }
  building = true;
  try {
    assert.equal(await code(stage.startSound(id, {origin: 'manual'})), 'build-running');
    // A revoice calls from inside its own job: neither refusal applies to it.
    revoicing = true;
    assert.equal(await code(stage.startSound(id, {origin: 'revoice', run: silentDesigner}).then(() => stage.soundSettled(id))), null);
  } finally {
    building = false;
    revoicing = false;
  }
  const {run, ready} = stoppable();
  await stage.startSound(id, {origin: 'manual', replace: true, scenes: ['s01'], run});
  await ready;
  assert.equal(await code(stage.startSound(id, {origin: 'manual'})), 'sound-running');
  await stage.cancelSound(id, 'test');

  const untimed = box.makeProject({timed: false});
  assert.equal(await code(stage.startSound(untimed.id, {origin: 'manual'})), 'no-timings');
  const realEngines = stage.soundDeps.engines;
  stage.soundDeps.engines = async () => [{id: 'python', available: false, reason: 'not installed'}];
  try {
    assert.equal(await code(stage.startSound(id, {origin: 'manual'})), 'no-engine');
  } finally {
    stage.soundDeps.engines = realEngines;
  }
});

test('a stage left running by a previous process is marked stopped at start-up', async () => {
  const {id} = await project();
  await updateProject(id, (p) => {
    p.build = {...p.build, sound: {state: 'running', total: 3, done: 1, placed: 1, silent: 0, failed: [], holdingBuild: true, startedAt: new Date().toISOString()}};
  });
  await stage.recoverInterruptedSound();
  const s = (await loadProject(id)).build.sound!;
  assert.equal(s.state, 'stopped');
  assert.equal(s.holdingBuild, undefined);
  assert.ok(s.finishedAt);
  assert.ok(fs.existsSync(path.join(box.projectsDir, id, 'project.json')));
});
