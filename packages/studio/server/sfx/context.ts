// What a sound agent reads before it designs: the stretch of the video it works on (scenes, what
// happens on screen and when, the spoken words and the pauses between them) and how the mix
// stands there (channels, clips, the ducker). Also the project facts the tools share: frame rate,
// length, word spans and pauses.
import fs from 'node:fs';
import path from 'node:path';
import {isVoice, type AudioMix} from '../../shared/audioMix';
import {SAMPLE_ID_RE, type SampleEntry, type SampleId} from '../../shared/projectAudio';
import type {SfxClass, SfxRecipe} from '../../shared/sound';
import type {Project, SceneDesign, SceneId, Treatment, VoiceTimings} from '../../shared/types';
import {validatePlan, type Plan} from '../build/plan';
import {readDesignFile, readTreatmentFile} from '../build/story';
import {cueTokens, findRun} from '../build/text';
import {beatSlots, sceneWords, type BeatSlot} from '../build/timing';
import {log} from '../log';
import type {McpLaunch} from '../mcp/launch';
import {ToolError} from '../mcp/registry';
import {sfxDeps} from './deps';
import {duckingOf, voiceLevel} from './levels';

export const MAX_RANGE_SEC = 120;
const MAX_SCENES = 6;
const MAX_WORDS = 600;
export const CLIPS_PER_CHANNEL = 40;
const SOURCE_CHARS = 12_000;
/** Shortest pause between words that counts as a gap; a gap this long or longer is a phrase break. */
export const GAP_MIN = 0.25;
const PHRASE_MIN = 0.4;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export type SoundProject = {
  project: Project;
  dir: string;
  fps: number;
  /** Length of the video in seconds. */
  durationSec: number;
  timings: VoiceTimings | null;
  slots: BeatSlot[];
};

/** The project facts the tools share; timings may be missing (an untimed voiceover). */
export const soundProject = async (projectId: string): Promise<SoundProject> => {
  const project = await sfxDeps.loadProject(projectId);
  const timings = await sfxDeps.readTimings(projectId);
  const fps = project.fps;
  const slots = timings ? beatSlots(timings, fps) : [];
  const last = slots.at(-1);
  const slotsEnd = last ? (last.from + last.frames) / fps : 0;
  return {project, dir: sfxDeps.projectDir(projectId), fps, durationSec: Math.max(project.audio?.duration ?? 0, timings?.audio.duration ?? 0, slotsEnd), timings, slots};
};

export type Span = {start: number; end: number};
export type Gap = {from: number; to: number; dur: number; phrase: boolean};

/** The spoken words as time spans on the timeline, in order. */
export const wordSpans = (timings: VoiceTimings | null): Span[] => (timings?.words ?? []).filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end)).map((w) => ({start: w.start, end: w.end}));

/** Pauses of at least GAP_MIN between the words inside [from, to], including the edges. */
export const gapsIn = (words: Span[], from: number, to: number): Gap[] => {
  const inside = words.filter((w) => w.end > from && w.start < to);
  const out: Gap[] = [];
  let at = from;
  for (const w of inside) {
    if (w.start - at >= GAP_MIN) out.push({from: r3(at), to: r3(w.start), dur: r3(w.start - at), phrase: w.start - at >= PHRASE_MIN});
    at = Math.max(at, w.end);
  }
  if (to - at >= GAP_MIN) out.push({from: r3(at), to: r3(to), dur: r3(to - at), phrase: to - at >= PHRASE_MIN});
  return out;
};

/** A recipe when `raw` is one this application wrote; else null. */
export const recipeOf = (raw: unknown): SfxRecipe | null => {
  const r = raw as Partial<SfxRecipe> | null;
  return r && typeof r === 'object' && r.v === 1 && typeof r.engine === 'string' && typeof r.class === 'string' ? (r as SfxRecipe) : null;
};

/** Sample entries read once per call. */
export const sampleCache = (projectId: string) => {
  const seen = new Map<SampleId, Promise<SampleEntry | null>>();
  return (id: SampleId): Promise<SampleEntry | null> => {
    if (!SAMPLE_ID_RE.test(id)) return Promise.resolve(null);
    let p = seen.get(id);
    if (!p) {
      p = sfxDeps.audio.getSample(projectId, id).catch((e) => {
        log('warn', 'sfx', 'a sample could not be read for the sound context', {projectId, sample: id}, e);
        return null;
      });
      seen.set(id, p);
    }
    return p;
  };
};

export type ClipView = {id: string; sample: string; name: string; start: number; end: number; gainDb: number; generated: boolean; class?: SfxClass; by?: 'chat' | 'soundDesigner'};
export type ChannelView = {id: string; name: string; kind: 'voice' | 'background'; mute: boolean; gainDb: number; empty: boolean; clips: ClipView[]};

const db = (gain: number) => (gain > 0 ? Math.round(20 * Math.log10(gain) * 10) / 10 : -120);

/** The mix's channels with the clips that overlap `range` (all when null), at most `perChannel`
 * per channel in start order. */
export const channelsView = async (mix: AudioMix, sample: (id: SampleId) => Promise<SampleEntry | null>, range: {from: number; to: number} | null, perChannel = CLIPS_PER_CHANNEL): Promise<{channels: ChannelView[]; truncated: boolean}> => {
  let truncated = false;
  const channels: ChannelView[] = [];
  for (const [i, c] of mix.channels.entries()) {
    const hits = c.clips
      .filter((k) => !range || (k.start < range.to && k.start + (k.out - k.in) > range.from))
      .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    if (hits.length > perChannel) truncated = true;
    const clips: ClipView[] = [];
    for (const k of hits.slice(0, perChannel)) {
      const e = await sample(k.sample);
      const recipe = recipeOf(e?.recipe);
      clips.push({
        id: k.id,
        sample: k.sample,
        name: e?.name ?? '(missing sample)',
        start: r3(k.start),
        end: r3(k.start + (k.out - k.in)),
        gainDb: db(k.gain),
        generated: e?.origin === 'generated',
        ...(recipe ? {class: recipe.class, by: recipe.origin?.role} : {}),
      });
    }
    channels.push({id: c.id, name: `${isVoice(c.id) ? 'Voiceover' : 'Background'} A${i + 1}`, kind: isVoice(c.id) ? 'voice' : 'background', mute: c.mute, gainDb: db(c.gain), empty: c.clips.length === 0, clips});
  }
  return {channels, truncated};
};

// ---------------------------------------------------------------- scenes and their events

type SceneEvent = {t: number; dur: number | null; kind: 'timeline' | 'payoff' | 'camera' | 'cue' | 'cut'; element?: string; action: string; cue?: string; approx?: true};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'sfx', 'a project file could not be read for the sound context', {file}, e);
    return null;
  }
};

/** Literal cue('…') / at('…') phrases of a scene's source. */
const CUE_CALL = /\b(?:cue|at)\(\s*(['"`])((?:\\.|(?!\1).)*?)\1/g;

type SceneSources = {treatment: Treatment | null; plan: Plan | null; design: (beat: number) => SceneDesign | null};

const sourcesOf = (sp: SoundProject): SceneSources => {
  const {dir, project, timings, fps} = sp;
  let treatment: Treatment | null = null;
  let plan: Plan | null = null;
  if (project.mode === 'auto') {
    const t = readTreatmentFile(dir);
    treatment = t.treatment;
    if (!treatment && t.exists) log('warn', 'sfx', 'the treatment is unusable; scenes are described without it', {projectId: project.id, problems: t.fatal.slice(0, 3)});
  } else {
    const raw = readJson(path.join(dir, 'plan.json'));
    plan = raw ? validatePlan(raw, null).plan : null;
  }
  const designs = new Map<number, SceneDesign | null>();
  const design = (beat: number) => {
    if (!treatment || !timings) return null;
    if (!designs.has(beat)) designs.set(beat, readDesignFile(dir, treatment, timings, fps, beat + 1).design);
    return designs.get(beat) ?? null;
  };
  return {treatment, plan, design};
};

const describeScene = (sp: SoundProject, src: SceneSources, sceneId: SceneId, slot: BeatSlot, includeSource: boolean, truncated: Set<string>) => {
  const {project, timings, fps} = sp;
  const meta = project.scenes.find((s) => s.id === sceneId);
  const from = slot.start;
  const to = slot.start + slot.frames / fps;
  const clampT = (t: number) => r3(Math.min(to, Math.max(from, t)));
  const words = timings ? sceneWords(timings, fps, slot.beat) : [];
  const tokens = words.map((w) => w.word);
  const cueTime = (phrase: string): number | null => {
    const i = findRun(tokens, cueTokens(phrase));
    return i < 0 ? null : from + words[i].frame / fps;
  };
  const events: SceneEvent[] = [];
  const at = (phrase: string, offsetSec: number, e: Omit<SceneEvent, 't'>) => {
    const t = cueTime(phrase);
    events.push(t === null ? {...e, t: r3(from), approx: true} : {...e, t: clampT(t + offsetSec)});
  };
  const out: Record<string, unknown> = {id: sceneId, beat: slot.beat, title: meta?.title ?? `Scene ${slot.beat + 1}`, from: r3(from), to: r3(to), narration: slot.text};
  const row = src.treatment?.scenes[slot.beat];
  const design = src.design(slot.beat);
  const listed = new Set<string>();
  if (row) Object.assign(out, {register: row.register, dimension: row.dimension, point: row.point, idea: row.idea, transitionIn: row.transitionIn});
  if (src.treatment) {
    const k = src.treatment.acts.findIndex((a) => a.scenes.includes(slot.beat + 1));
    if (k >= 0) {
      const act = src.treatment.acts[k];
      out.act = {index: k, first: act.scenes[0] === slot.beat + 1, last: act.scenes.at(-1) === slot.beat + 1};
    }
  }
  if (design) {
    Object.assign(out, {
      concept: design.concept,
      shot: design.shot,
      layers: design.layers.map((l) => ({id: l.id, element: l.element, depth: l.depth})),
      handover: design.handover,
      text: design.text.map((t) => t.content),
      ...(design.places?.length ? {places: design.places} : {}),
    });
    for (const k of design.timeline) {
      listed.add(k.cue.toLowerCase());
      at(k.cue, (k.offsetF ?? 0) / fps, {kind: 'timeline', dur: r3(k.durF / fps), element: k.element, action: k.action, cue: k.cue});
    }
    listed.add(design.payoff.cue.toLowerCase());
    at(design.payoff.cue, 0, {kind: 'payoff', dur: 0, action: design.payoff.what, cue: design.payoff.cue});
    const keys = design.camera3d?.keys ?? design.camera?.keys ?? [];
    if (keys.length >= 2) keys.forEach((key, k) => at(key.cue, (key.frame ?? 0) / fps, {kind: 'camera', dur: null, action: `camera reaches key ${k}`, cue: key.cue}));
  }
  const planScene = src.plan?.scenes[slot.beat];
  if (planScene) {
    Object.assign(out, {point: planScene.intent, concept: planScene.visual});
    for (const c of planScene.cues) {
      listed.add(c.phrase.toLowerCase());
      at(c.phrase, 0, {kind: 'cue', dur: null, action: c.action, cue: c.phrase});
    }
  }
  let source: string | null = null;
  try {
    source = fs.readFileSync(path.join(sp.dir, meta?.file ?? `scenes/${sceneId}.tsx`), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'sfx', 'a scene source could not be read for the sound context', {projectId: project.id, scene: sceneId}, e);
  }
  if (source) {
    for (const m of source.matchAll(CUE_CALL)) {
      const phrase = m[2];
      if (!phrase || listed.has(phrase.toLowerCase())) continue;
      listed.add(phrase.toLowerCase());
      at(phrase, 0, {kind: 'cue', dur: null, action: 'cue in the scene code', cue: phrase});
    }
    if (includeSource) {
      out.source = source.slice(0, SOURCE_CHARS);
      if (source.length > SOURCE_CHARS) truncated.add('source');
    }
  }
  events.push({t: r3(from), dur: null, kind: 'cut', action: row?.transitionIn ?? 'cut'});
  out.events = events.sort((a, b) => a.t - b.t);
  return out;
};

// ---------------------------------------------------------------- the tool

/** A build names each scene after its beat (s01 is beat 0), and writes it before the timeline
 * places it: a scene of a build in progress is found by that name. */
const BUILD_SCENE_RE = /^s(\d{2,3})$/;
const buildSceneId = (beat: number): SceneId => `s${String(beat + 1).padStart(2, '0')}`;

/** The scenes over the beats: the placed ones, and for a beat nothing is placed on, the build's
 * scene of that beat when its file exists (during a build). */
const scenesOverBeats = (sp: SoundProject): {sceneId: SceneId; beat: number}[] => {
  const placed = sp.project.timeline.slots.filter((s): s is typeof s & {sceneId: SceneId} => !!s.sceneId).map((s) => ({sceneId: s.sceneId, beat: s.beat}));
  const covered = new Set(placed.map((s) => s.beat));
  const unplaced = sp.slots
    .filter((b) => !covered.has(b.beat) && fs.existsSync(path.join(sp.dir, 'scenes', `${buildSceneId(b.beat)}.tsx`)))
    .map((b) => ({sceneId: buildSceneId(b.beat), beat: b.beat}));
  return [...placed, ...unplaced].sort((a, b) => a.beat - b.beat);
};

export type ContextArgs = {scene?: string; from?: number; to?: number; include?: 'source'[]};

export const sfxContext = async (launch: McpLaunch, args: ContextArgs) => {
  const sp = await soundProject(launch.projectId);
  if (!sp.timings) throw new ToolError('no-timings', 'the voiceover is not timed yet, so there is nothing to place sounds against');
  const truncated = new Set<string>();
  const scenes0 = scenesOverBeats(sp);
  const sceneSlot = (id: string) => {
    const slot = scenes0.find((s) => s.sceneId === id);
    let beat = slot ? sp.slots[slot.beat] : undefined;
    // A build scene not placed yet (or placed on no beat) still has the beat its name gives.
    const m = beat ? null : BUILD_SCENE_RE.exec(id);
    if (m) {
      beat = sp.slots[Number(m[1]) - 1];
      if (beat) log('debug', 'sfx', 'a scene that is not placed is read on the beat its name gives', {projectId: launch.projectId, sceneId: id, beat: beat.beat});
    }
    if (!beat) throw new ToolError('not-found', `there is no placed scene ${id}`, {what: 'scene'});
    return beat;
  };
  let range: {from: number; to: number};
  const hasRange = args.from !== undefined || args.to !== undefined;
  if (args.scene !== undefined && hasRange) throw new ToolError('invalid-input', 'give a scene or from and to, not both');
  if (args.scene !== undefined || (!hasRange && launch.scope.sceneId)) {
    const slot = sceneSlot(args.scene ?? (launch.scope.sceneId as string));
    range = {from: slot.start, to: slot.start + slot.frames / sp.fps};
  } else if (args.from !== undefined && args.to !== undefined) {
    const from = Math.min(sp.durationSec, Math.max(0, args.from));
    const to = Math.min(sp.durationSec, Math.max(0, args.to));
    if (to <= from) throw new ToolError('invalid-input', '"to" must be after "from" inside the video');
    if (to - from > MAX_RANGE_SEC) throw new ToolError('range-too-long', `a range may span at most ${MAX_RANGE_SEC} s`);
    range = {from, to};
  } else {
    throw new ToolError('invalid-input', 'give a scene, or both from and to');
  }

  const src = sourcesOf(sp);
  const overlapping = scenes0.filter((s) => {
    const b = sp.slots[s.beat];
    return b && b.start < range.to && b.start + b.frames / sp.fps > range.from;
  });
  if (overlapping.length > MAX_SCENES) truncated.add('scenes');
  const scenes = overlapping.slice(0, MAX_SCENES).map((s) => describeScene(sp, src, s.sceneId, sp.slots[s.beat], args.include?.includes('source') ?? false, truncated));

  const inRange = sp.timings.words.filter((w) => w.end > range.from && w.start < range.to);
  if (inRange.length > MAX_WORDS) truncated.add('words');
  const words = inRange.slice(0, MAX_WORDS).map((w) => ({t: r3(w.start), end: r3(w.end), text: w.text}));
  const gaps = gapsIn(wordSpans(sp.timings), range.from, range.to);

  const mix = await sfxDeps.audio.readMix(launch.projectId);
  const view = await channelsView(mix, sampleCache(launch.projectId), range);
  if (view.truncated) truncated.add('clips');

  let voice: Awaited<ReturnType<typeof voiceLevel>> = null;
  try {
    voice = await voiceLevel(launch.projectId);
  } catch (e) {
    log('warn', 'sfx', 'the voice level could not be measured; the context reports none', {projectId: launch.projectId}, e);
  }
  return {
    project: {fps: sp.fps, durationSec: r3(sp.durationSec), mode: sp.project.mode},
    voice,
    range: {from: r3(range.from), to: r3(range.to)},
    scenes,
    words,
    gaps,
    channels: view.channels,
    ducking: duckingOf(mix.duck),
    ...(launch.role === 'soundDesigner' && launch.scope.bed ? {bed: launch.scope.bed} : {}),
    ...(truncated.size ? {truncated: [...truncated]} : {}),
  };
};
