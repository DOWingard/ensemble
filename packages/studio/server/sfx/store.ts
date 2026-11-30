// Keeping, placing, changing and removing generated sounds. Every write goes through the audio ops
// (the only writer of the mix and the sample store); this module adds the rules of sound design:
// the level a sound is stored at, the checks a kept sound must pass, where a clip may start (inside
// the video, the launch's window, clear of word onsets for the sound designer), which channel
// takes it, and which clips a launch may touch.
//
// No artifact is left by a refusal: a placement is checked against the draft before anything is
// stored, the samples are written to a scratch file that is removed in a `finally` (the import
// consumes it on success), and a sample stored for a placement that then fails is deleted again.
import {CLIP_ID_RE, SAMPLE_ID_RE, type SampleEntry, type SampleId} from '../../shared/projectAudio';
import {MIX_LIMITS, backgroundChannels, channelName, channelTag, clipsOfSample, findChannel, findClip, isVoice, type AudioMix, type MixChannel, type MixClip} from '../../shared/audioMix';
import {NEW_CHANNEL, type ClipInput, type ClipPatch} from '../../shared/mixOps';
import {SFX_SAMPLE_RATE, type SfxClass, type SfxLevel, type SfxRecipe, type SfxStats} from '../../shared/sound';
import {reservedChannels} from '../agent/keyword-actions';
import {log} from '../log';
import type {McpLaunch} from '../mcp/launch';
import {ToolError} from '../mcp/registry';
import {GAP_MIN, gapsIn, recipeOf, sampleCache, soundProject, wordSpans, type Gap, type SoundProject, type Span} from './context';
import {sfxDeps} from './deps';
import {drafts, type Draft} from './drafts';
import {CLASS_LEVELS, NO_VOICE_ANCHOR_LUFS, bakeGain, levelFor, scaled, voiceLevel} from './levels';
import {checksOk, failedBlocking, runChecks, shiftStats} from './stats';
import {writeWavF32} from './wav';

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const gainDbOf = (g: number) => (g > 0 ? Math.round(20 * Math.log10(g) * 100) / 100 : -120);
const ctxOf = (launch: McpLaunch) => ({by: 'agent' as const, trace: launch.trace});

/** Translates a refusal of the audio ops into the tool error the agent reads; anything else is
 * returned as it is (and becomes an internal error). */
export const toolErrorOf = (e: unknown): unknown => {
  if (e instanceof ToolError) return e;
  const code = (e as {code?: unknown})?.code;
  const message = (e as Error)?.message ?? String(e);
  switch (code) {
    case 'no-sample':
      return new ToolError('not-found', message, {what: 'sample'});
    case 'no-clip':
      return new ToolError('not-found', message, {what: 'clip'});
    case 'no-channel':
      return new ToolError('not-found', message, {what: 'channel'});
    case 'voice-channel':
      return new ToolError('voice-channel', 'the voiceover channel (a1) cannot hold sound effects');
    case 'channel-limit':
      return new ToolError('channel-limit', `the mix already has ${MIX_LIMITS.backgrounds} background channels; place the sound on an existing channel`);
    case 'clip-limit':
      return new ToolError('clip-limit', 'that channel holds as many clips as it may; use another channel');
    case 'sample-in-use':
      return new ToolError('in-use', message);
    case 'bad-op':
      return new ToolError('invalid-input', message);
    default:
      return e;
  }
};

// ---------------------------------------------------------------- level and checks

type Anchor = {lufs: number; speechBandDb: number | null; known: boolean};

/** The voice's loudness the levels refer to, or the stand-in when it is not known. */
export const anchorOf = async (projectId: string): Promise<Anchor> => {
  try {
    const v = await voiceLevel(projectId);
    if (v) return {lufs: v.loudnessLufs, speechBandDb: v.speechBandDb, known: true};
  } catch (e) {
    log('warn', 'sfx', 'the voice level could not be measured; levels refer to the stand-in', {projectId, anchorLufs: NO_VOICE_ANCHOR_LUFS}, e);
  }
  return {lufs: NO_VOICE_ANCHOR_LUFS, speechBandDb: null, known: false};
};

/** Level, gain and checks of a draft at `level`. */
export const judge = (d: Draft, level: SfxLevel, anchor: Anchor) => {
  const bake = bakeGain(d.rawStats, level, anchor.lufs);
  const checks = runChecks({
    raw: d.rawStats,
    pcm: d.pcm,
    channels: d.channels,
    cls: d.cls,
    level,
    bakeDb: bake.bakeDb,
    window: CLASS_LEVELS[d.cls].window,
    maxRelVoiceLu: bake.tooHot ? bake.maxRelVoiceLu : undefined,
    nonFinite: d.nonFinite,
    ...d.flags,
    transientMs: d.recipe.transientMs,
    voiceSpeechBandDb: anchor.speechBandDb,
    parent: d.parent ? {seed: d.parent.seed, renderSha256: d.parent.renderSha256} : undefined,
    seed: d.recipe.seed,
    renderSha256: d.recipe.renderSha256,
  });
  return {bake, checks, ok: checksOk(checks)};
};

export type Stored = {sample: SampleEntry; reused: boolean; bakeDb: number; stats: SfxStats; level: SfxLevel};

/**
 * Stores a draft as a generated sample at `level` (the draft's own, else its class's). Refuses
 * with `too-hot` or `checks-failed` before anything is written. The draft itself stays; the
 * caller drops it once everything it does with the sample has succeeded.
 */
export const storeDraft = async (launch: McpLaunch, d: Draft, o: {name?: string; level?: Partial<SfxLevel> | null; parent?: SampleId}): Promise<Stored> => {
  const level = levelFor(d.cls, o.level ?? d.level);
  const anchor = await anchorOf(launch.projectId);
  const {bake, checks, ok} = judge(d, level, anchor);
  if (bake.tooHot) throw new ToolError('too-hot', `that level would pass −1 dBTP; the highest reachable relVoiceLu is ${bake.maxRelVoiceLu}`, {maxRelVoiceLu: bake.maxRelVoiceLu});
  if (!ok) {
    const failed = failedBlocking(checks);
    throw new ToolError('checks-failed', `blocking checks fail: ${failed.join(', ')}`, {failed});
  }
  const stats = shiftStats(d.rawStats, bake.bakeDb);
  const parent = o.parent ?? d.recipe.parent;
  const recipe: SfxRecipe = {
    ...d.recipe,
    ...(parent ? {parent} : {}),
    level,
    bakeDb: bake.bakeDb,
    stats,
    origin: {role: launch.role, ...(launch.scope.sceneId ? {sceneId: launch.scope.sceneId} : {}), trace: launch.trace},
    createdAt: new Date(sfxDeps.now()).toISOString(),
  };
  const file = await sfxDeps.audio.scratchFile(launch.projectId, '.wav');
  try {
    await writeWavF32(file, scaled(d.pcm, bake.bakeDb), d.channels);
    const out = await sfxDeps.audio.importSample(launch.projectId, {file, name: o.name ?? d.name, folder: 'sfx', origin: 'generated', recipe}, ctxOf(launch));
    launch.ledger.push({op: 'keep', sample: out.sample.id});
    log('info', 'sfx', out.reused ? 'kept sound matched a stored sample' : 'sound kept', {projectId: launch.projectId, trace: launch.trace, draft: d.id, sample: out.sample.id, bakeDb: bake.bakeDb});
    return {sample: out.sample, reused: out.reused, bakeDb: bake.bakeDb, stats, level};
  } finally {
    // The import consumed the file when it ran; this removes it when the write or the import failed first.
    await sfxDeps.audio.dropScratch(launch.projectId, file).catch((e) => log('warn', 'sfx', 'a scratch file could not be removed', {projectId: launch.projectId, file}, e));
  }
};

/** Deletes a sample a failed step stored, so the refusal leaves nothing behind. */
const unstore = async (launch: McpLaunch, s: Stored, why: string) => {
  if (s.reused) return;
  try {
    await sfxDeps.audio.deleteSample(launch.projectId, s.sample.id, ctxOf(launch), {clips: 'refuse'});
    launch.ledger.push({op: 'remove', sample: s.sample.id});
    log('info', 'sfx', 'sample stored for a failed step was deleted again', {projectId: launch.projectId, trace: launch.trace, sample: s.sample.id, why});
  } catch (e) {
    log('error', 'sfx', 'a sample stored for a failed step could not be deleted', {projectId: launch.projectId, trace: launch.trace, sample: s.sample.id, why}, e);
  }
};

const draftOf = (launch: McpLaunch, id: string): Draft => {
  const d = drafts.get(launch, id);
  if (!d) throw new ToolError('not-found', `there is no draft ${id} (it was kept, dropped by a limit, or never made); render it again`, {what: 'draft'});
  return d;
};

// ---------------------------------------------------------------- keep

export const keep = async (launch: McpLaunch, args: {draft: string; name?: string; level?: Partial<SfxLevel>}) => {
  const d = draftOf(launch, args.draft);
  const s = await storeDraft(launch, d, {name: args.name, level: args.level});
  drafts.remove(launch, d.id, 'kept');
  return {sample: {id: s.sample.id, name: s.sample.name, durationSec: r3(s.sample.duration), channels: s.sample.channels}, bakeDb: s.bakeDb, stats: s.stats};
};

// ---------------------------------------------------------------- placing

type Source = {duration: number; transientMs: number | null; cls: SfxClass | null; level: SfxLevel | null; generated: boolean};

/** Speech near time T: a word onset just after or around it, or speech under a loud sound. */
const speechAt = (words: Span[], T: number, level: SfxLevel | null) => ({
  near: words.some((w) => T >= w.start - 0.1 && T <= w.start + 0.15),
  loud: !!level && level.relVoiceLu > -15 && words.some((w) => T >= w.start - 0.05 && T <= w.end + 0.05),
});

/** The pause (of at least GAP_MIN) a sound at T is moved into most cheaply; the earlier on a tie. */
export const nearestGap = (gaps: Gap[], T: number): {from: number; to: number} | undefined => {
  let best: {gap: Gap; cost: number} | null = null;
  for (const g of gaps) {
    if (g.dur < GAP_MIN) continue;
    const lo = g.from + 0.08;
    const hi = Math.max(lo, g.to - 0.1);
    const cost = Math.abs(Math.min(hi, Math.max(lo, T)) - T);
    if (!best || cost < best.cost) best = {gap: g, cost};
  }
  return best ? {from: best.gap.from, to: best.gap.to} : undefined;
};

/** Share of [a, b] covered by words. */
const speechShare = (words: Span[], a: number, b: number) => {
  let covered = 0;
  for (const w of words) covered += Math.max(0, Math.min(b, w.end) - Math.max(a, w.start));
  return b > a ? covered / (b - a) : 0;
};

const generatedKind = async (c: MixChannel, sample: (id: SampleId) => Promise<SampleEntry | null>): Promise<'bed' | 'other' | 'mixed' | 'empty'> => {
  if (!c.clips.length) return 'empty';
  let kind: 'bed' | 'other' | null = null;
  for (const k of c.clips) {
    const r = recipeOf((await sample(k.sample))?.recipe);
    if (!r) return 'mixed';
    const mine = r.class === 'bed' ? 'bed' : 'other';
    if (kind && kind !== mine) return 'mixed';
    kind = mine;
  }
  return kind ?? 'mixed';
};

const overlaps = (c: MixChannel, a: number, b: number) => c.clips.some((k) => k.start < b && k.start + (k.out - k.in) > a);

/** The channel "auto" picks: the first lane holding only generated sounds of the same kind (beds
 * with beds) that is free over the clip; a new lane when none is; when no lane may be added, the
 * least loaded lane of that kind, else of any kind. A lane in `reserved` (prepared by a running
 * turn's keyword action for its own sound) is never picked. */
const autoChannel = async (mix: AudioMix, cls: SfxClass | null, a: number, b: number, sample: (id: SampleId) => Promise<SampleEntry | null>, reserved: ReadonlySet<string>): Promise<string> => {
  const want = cls === 'bed' ? 'bed' : 'other';
  const all = backgroundChannels(mix);
  const lanes = all.filter((c) => !reserved.has(c.id));
  if (lanes.length < all.length) log('debug', 'sfx', '"auto" leaves the channels a running turn reserved alone', {reserved: [...reserved]});
  const sameKind: MixChannel[] = [];
  for (const c of lanes) {
    const kind = await generatedKind(c, sample);
    if (kind === 'empty' || kind === want) {
      sameKind.push(c);
      if (!overlaps(c, a - 0.01, b + 0.01)) return c.id;
    }
  }
  if (all.length < MIX_LIMITS.backgrounds) return NEW_CHANNEL;
  const pool = sameKind.length ? sameKind : lanes;
  if (!pool.length) {
    log('warn', 'sfx', '"auto" found no channel: every background channel is reserved and none can be added', {reserved: [...reserved], limit: MIX_LIMITS.backgrounds});
    throw new ToolError('channel-limit', `every background channel is reserved by a turn that is still running, and a project can have at most ${MIX_LIMITS.backgrounds}; name a channel or try again later`);
  }
  const least = pool.reduce((x, y) => (y.clips.length < x.clips.length ? y : x));
  log('info', 'sfx', 'every background channel is in use; the least loaded one takes the clip', {channel: least.id, clips: least.clips.length});
  return least.id;
};

/** A channel a clip may go on: an existing background lane. */
const laneOf = (mix: AudioMix, id: string): MixChannel => {
  if (isVoice(id)) throw new ToolError('voice-channel', 'the voiceover channel (a1) cannot hold sound effects');
  const c = findChannel(mix, id);
  if (!c) throw new ToolError('not-found', `the mix has no channel ${id}`, {what: 'channel'});
  return c;
};

/** True when an `ownOnly` launch may touch the clip: it placed it, or its scope names it. */
const owns = (launch: McpLaunch, clip: string) => launch.ledger.some((o) => o.op === 'place' && o.clip === clip) || (launch.scope.ownClips ?? []).includes(clip);

const clipView = (mix: AudioMix, c: MixClip) => ({id: c.id, channel: findClip(mix, c.id)?.channel.id ?? '', start: r3(c.start), end: r3(c.start + (c.out - c.in)), gainDb: gainDbOf(c.gain), fadeIn: r3(c.fadeIn), fadeOut: r3(c.fadeOut)});

const clipsPlaced = (launch: McpLaunch) => launch.ledger.filter((o) => o.op === 'place').length;

export type PlaceArgs = {
  draft?: string;
  sample?: string;
  channel: string;
  at?: number;
  alignTransientTo?: number;
  trim?: {in?: number; out?: number};
  fadeIn?: number;
  fadeOut?: number;
  level?: Partial<SfxLevel>;
  name?: string;
  force?: boolean;
};

export const place = async (launch: McpLaunch, args: PlaceArgs) => {
  if ((args.draft === undefined) === (args.sample === undefined)) throw new ToolError('invalid-input', 'give exactly one of draft and sample');
  if ((args.at === undefined) === (args.alignTransientTo === undefined)) throw new ToolError('invalid-input', 'give exactly one of at and alignTransientTo');
  if (clipsPlaced(launch) >= launch.scope.limits.clips) throw new ToolError('clip-budget', `this run may place at most ${launch.scope.limits.clips} clips`);
  const projectId = launch.projectId;
  const sample = sampleCache(projectId);

  // What is placed.
  let d: Draft | null = null;
  let entry: SampleEntry | null = null;
  let src: Source;
  if (args.draft !== undefined) {
    d = draftOf(launch, args.draft);
    src = {duration: d.frames / SFX_SAMPLE_RATE, transientMs: d.recipe.transientMs, cls: d.cls, level: levelFor(d.cls, args.level ?? d.level), generated: true};
  } else {
    entry = SAMPLE_ID_RE.test(args.sample as string) ? await sample(args.sample as string) : null;
    if (!entry) throw new ToolError('not-found', `the project has no sample ${args.sample}`, {what: 'sample'});
    const r = recipeOf(entry.recipe);
    src = {duration: entry.duration, transientMs: r?.transientMs ?? null, cls: r?.class ?? null, level: r?.level ?? null, generated: entry.origin === 'generated'};
  }

  // Where it goes, checked before anything is written.
  const sp: SoundProject = await soundProject(projectId);
  const tIn = args.trim?.in ?? 0;
  const tOut = Math.min(args.trim?.out ?? src.duration, src.duration);
  const dur = tOut - tIn;
  if (dur < 0.02) throw new ToolError('invalid-input', `the trimmed sound must last at least 0.02 s (it is ${r3(Math.max(0, dur))} s of ${r3(src.duration)} s)`);
  const lead = Math.max(0, (src.transientMs ?? 0) / 1000 - tIn);
  const warnings: ('clamped-start' | 'near-word-onset' | 'over-speech-loud' | 'dense')[] = [];
  let start = args.at ?? (args.alignTransientTo as number) - lead + 0.5 / sp.fps;
  if (start < 0) {
    start = 0;
    warnings.push('clamped-start');
  }
  if (start + dur > sp.durationSec + 5) throw new ToolError('out-of-range', `the clip would end at ${r3(start + dur)} s; the video is ${r3(sp.durationSec)} s long`);
  const w = launch.scope.window;
  if (w && (start < w.from || start > w.to)) throw new ToolError('out-of-scope', `this run may start clips only between ${r3(w.from)} s and ${r3(w.to)} s`);
  const bed = src.cls === 'bed';
  const fadeIn = args.fadeIn ?? (bed ? 1 : 0);
  const fadeOut = args.fadeOut ?? (bed ? 1.5 : 0);
  if (bed && (fadeIn < 0.25 || fadeOut < 0.25)) throw new ToolError('invalid-input', 'a bed fades in and out over at least 0.25 s');
  if (fadeIn > dur / 2 || fadeOut > dur / 2) throw new ToolError('invalid-input', `each fade may last at most half the clip (${r3(dur / 2)} s)`);

  const T = start + lead;
  const words = wordSpans(sp.timings);
  let gap: {from: number; to: number} | undefined;
  if (!bed) {
    const s = speechAt(words, T, src.level);
    if (s.near || s.loud) {
      gap = nearestGap(gapsIn(words, 0, sp.durationSec), T);
      if (launch.role === 'soundDesigner' && !args.force) {
        throw new ToolError('speech-collision', s.near ? 'the attack lands on or just before a word; move it into a pause' : 'a loud sound over speech; move it into a pause or lower it below −15 LU', {nearestGap: gap ?? null});
      }
      if (s.near) warnings.push('near-word-onset');
      if (s.loud) warnings.push('over-speech-loud');
    }
  }

  const mix = await sfxDeps.audio.readMix(projectId);
  let channel: string;
  if (args.channel === 'new') channel = NEW_CHANNEL;
  else if (args.channel === 'auto') channel = await autoChannel(mix, src.cls, start, start + dur, sample, reservedChannels(projectId));
  else channel = laneOf(mix, args.channel).id;

  if (!bed) {
    let n = 0;
    for (const c of backgroundChannels(mix)) {
      for (const k of c.clips) {
        const r = recipeOf((await sample(k.sample))?.recipe);
        if (!r || r.class === 'bed') continue;
        const t = k.start + Math.max(0, (r.transientMs ?? 0) / 1000 - k.in);
        if (t >= T - 5 && t <= T + 5) n++;
      }
    }
    const story = sp.project.mode === 'auto';
    const limit = speechShare(words, T - 5, T + 5) > 0.5 ? (story ? 3 : 2) : story ? 6 : 4;
    if (n >= limit) warnings.push('dense');
  }

  // Store (a draft), then place; a failed placement deletes what it stored.
  let stored: Stored | null = null;
  if (d) stored = await storeDraft(launch, d, {name: args.name, level: args.level});
  const sampleId = stored?.sample.id ?? (entry as SampleEntry).id;
  const sampleName = stored?.sample.name ?? (entry as SampleEntry).name;
  let gain = 1;
  if (!d && args.level?.relVoiceLu !== undefined && src.level) gain = Math.min(MIX_LIMITS.clipGain, 10 ** ((args.level.relVoiceLu - src.level.relVoiceLu) / 20));
  const clip: ClipInput = {sample: sampleId, start, in: tIn, out: tOut, gain, fadeIn, fadeOut};
  let placedMix: AudioMix;
  let placed: MixClip;
  let channelId: string;
  try {
    if (channel === NEW_CHANNEL) {
      const out = await sfxDeps.audio.applyMixOps(projectId, [{op: 'channel.add'}, {op: 'clip.place', channel: NEW_CHANNEL, clip}], ctxOf(launch));
      placedMix = out.mix;
      const hit = findClip(out.mix, out.results[1].clip as string);
      if (!hit) throw new Error('the clip that was just placed is not in the mix');
      placed = hit.clip;
      channelId = hit.channel.id;
    } else {
      const out = await sfxDeps.audio.placeClip(projectId, channel, clip, ctxOf(launch));
      placedMix = out.mix;
      placed = out.clip;
      channelId = channel;
    }
  } catch (e) {
    if (stored) await unstore(launch, stored, 'placement failed');
    throw toolErrorOf(e);
  }
  if (d) drafts.remove(launch, d.id, 'kept');
  const created = channel === NEW_CHANNEL;
  launch.ledger.push({op: 'place', clip: placed.id, sample: sampleId, channel: channelId, start: placed.start, createdChannel: created});
  log('info', 'sfx', 'sound placed', {projectId, trace: launch.trace, clip: placed.id, sample: sampleId, channel: channelId, start: r3(placed.start), created, warnings});
  return {
    clip: clipView(placedMix, placed),
    sample: {id: sampleId, name: sampleName},
    channel: {id: channelId, name: `${channelName(channelId)} ${channelTag(placedMix, channelId)}`, created},
    transientAt: r3(placed.start + lead),
    warnings,
    ...(gap ? {nearestGap: gap} : {}),
    limits: {clipsLeft: Math.max(0, launch.scope.limits.clips - clipsPlaced(launch))},
  };
};

// ---------------------------------------------------------------- change

export type ChangeArgs = {
  clip: string;
  start?: number;
  alignTransientTo?: number;
  channel?: string;
  gainDb?: number;
  fadeIn?: number;
  fadeOut?: number;
  trim?: {in?: number; out?: number};
  replaceWith?: {draft: string; level?: Partial<SfxLevel>};
};

const clipHit = async (launch: McpLaunch, id: string) => {
  const mix = await sfxDeps.audio.readMix(launch.projectId);
  const hit = CLIP_ID_RE.test(id) ? findClip(mix, id) : null;
  if (!hit) throw new ToolError('not-found', `the mix has no clip ${id}`, {what: 'clip'});
  if (launch.scope.ownOnly && !owns(launch, id)) throw new ToolError('out-of-scope', 'this run may change only clips it placed for its scene');
  return {mix, ...hit};
};

/** Deletes a generated sample no clip plays any more; true when it went. */
const dropIfUnused = async (launch: McpLaunch, id: SampleId): Promise<boolean> => {
  const entry = await sfxDeps.audio.getSample(launch.projectId, id);
  if (!entry || entry.origin !== 'generated') return false;
  if (clipsOfSample(await sfxDeps.audio.readMix(launch.projectId), id).length) return false;
  try {
    await sfxDeps.audio.deleteSample(launch.projectId, id, ctxOf(launch), {clips: 'refuse'});
    launch.ledger.push({op: 'remove', sample: id});
    return true;
  } catch (e) {
    log('warn', 'sfx', 'an unused generated sample could not be deleted', {projectId: launch.projectId, trace: launch.trace, sample: id}, e);
    return false;
  }
};

export const change = async (launch: McpLaunch, args: ChangeArgs) => {
  const fields = ['start', 'alignTransientTo', 'channel', 'gainDb', 'fadeIn', 'fadeOut', 'trim', 'replaceWith'] as const;
  if (!fields.some((f) => args[f] !== undefined)) throw new ToolError('invalid-input', 'say what to change besides the clip');
  if (args.start !== undefined && args.alignTransientTo !== undefined) throw new ToolError('invalid-input', 'give start or alignTransientTo, not both');
  const {mix, clip} = await clipHit(launch, args.clip);
  const projectId = launch.projectId;
  const sp = await soundProject(projectId);
  const old = await sfxDeps.audio.getSample(projectId, clip.sample);
  const oldRecipe = recipeOf(old?.recipe);
  const patch: ClipPatch = {};
  let stored: Stored | null = null;
  let d: Draft | null = null;
  let transientMs = oldRecipe?.transientMs ?? null;
  let tIn = clip.in;
  let tOut = clip.out;
  let duration = old?.duration ?? clip.out;
  let start = clip.start;
  if (args.replaceWith) d = draftOf(launch, args.replaceWith.draft);
  if (args.channel !== undefined) patch.channel = laneOf(mix, args.channel).id;
  if (args.gainDb !== undefined) {
    const gain = clip.gain * 10 ** (args.gainDb / 20);
    if (gain > MIX_LIMITS.clipGain + 1e-9) throw new ToolError('gain-range', `a clip may be at most +12 dB; this one is at ${gainDbOf(clip.gain)} dB`, {maxGainDb: Math.round((12 - gainDbOf(clip.gain)) * 100) / 100});
    patch.gain = gain;
  }
  if (d) {
    // The new sound's attack lands where the old one's did.
    const newT = d.recipe.transientMs;
    if (transientMs !== null && newT !== null) start = start + (transientMs - newT) / 1000;
    transientMs = newT;
    duration = d.frames / SFX_SAMPLE_RATE;
    tIn = 0;
    tOut = duration;
  }
  if (args.trim) {
    tIn = args.trim.in ?? tIn;
    tOut = Math.min(args.trim.out ?? tOut, duration);
  }
  if (tOut - tIn < 0.02) throw new ToolError('invalid-input', 'the trimmed sound must last at least 0.02 s');
  const lead = Math.max(0, (transientMs ?? 0) / 1000 - tIn);
  if (args.start !== undefined) start = args.start;
  if (args.alignTransientTo !== undefined) start = args.alignTransientTo - lead + 0.5 / sp.fps;
  start = Math.max(0, start);
  const dur = tOut - tIn;
  if (start !== clip.start || d) patch.start = start;
  if (tIn !== clip.in || tOut !== clip.out || d) Object.assign(patch, {in: tIn, out: tOut});
  const fadeIn = args.fadeIn ?? Math.min(clip.fadeIn, dur / 2);
  const fadeOut = args.fadeOut ?? Math.min(clip.fadeOut, dur / 2);
  if (fadeIn > dur / 2 || fadeOut > dur / 2) throw new ToolError('invalid-input', `each fade may last at most half the clip (${r3(dur / 2)} s)`);
  if (fadeIn !== clip.fadeIn) patch.fadeIn = fadeIn;
  if (fadeOut !== clip.fadeOut) patch.fadeOut = fadeOut;
  if (start + dur > sp.durationSec + 5) throw new ToolError('out-of-range', `the clip would end at ${r3(start + dur)} s; the video is ${r3(sp.durationSec)} s long`);
  const w = launch.scope.window;
  if (w && patch.start !== undefined && (start < w.from || start > w.to)) throw new ToolError('out-of-scope', `this run may start clips only between ${r3(w.from)} s and ${r3(w.to)} s`);

  if (d) {
    stored = await storeDraft(launch, d, {level: args.replaceWith?.level, parent: old?.origin === 'generated' ? old.id : undefined});
    patch.sample = stored.sample.id;
  }
  let out: {mix: AudioMix; clip: MixClip};
  try {
    out = await sfxDeps.audio.updateClip(projectId, clip.id, patch, ctxOf(launch));
  } catch (e) {
    if (stored) await unstore(launch, stored, 'change failed');
    throw toolErrorOf(e);
  }
  if (d) drafts.remove(launch, d.id, 'kept');
  launch.ledger.push({op: 'change', clip: clip.id});
  let replaced: {old: string; removedOld: boolean} | undefined;
  if (stored && stored.sample.id !== clip.sample) replaced = {old: clip.sample, removedOld: await dropIfUnused(launch, clip.sample)};
  const now = stored?.sample ?? old;
  log('info', 'sfx', 'sound changed', {projectId, trace: launch.trace, clip: clip.id, fields: Object.keys(patch), replaced: replaced?.old ?? null});
  return {clip: clipView(out.mix, out.clip), sample: {id: out.clip.sample, name: now?.name ?? ''}, ...(replaced ? {replaced} : {}), warnings: [] as string[]};
};

// ---------------------------------------------------------------- remove

export const remove = async (launch: McpLaunch, args: {clip?: string; sample?: string; deleteSample?: boolean}) => {
  if ((args.clip === undefined) === (args.sample === undefined)) throw new ToolError('invalid-input', 'give exactly one of clip and sample');
  const projectId = launch.projectId;
  if (args.clip !== undefined) {
    const {clip} = await clipHit(launch, args.clip);
    try {
      await sfxDeps.audio.removeClip(projectId, clip.id, ctxOf(launch));
    } catch (e) {
      throw toolErrorOf(e);
    }
    launch.ledger.push({op: 'remove', clip: clip.id});
    const removedSample = args.deleteSample ? await dropIfUnused(launch, clip.sample) : false;
    log('info', 'sfx', 'clip removed', {projectId, trace: launch.trace, clip: clip.id, sampleDeleted: removedSample});
    return {removed: {clip: clip.id, ...(removedSample ? {sample: clip.sample} : {})}};
  }
  const id = args.sample as string;
  const entry = SAMPLE_ID_RE.test(id) ? await sfxDeps.audio.getSample(projectId, id) : null;
  if (!entry) throw new ToolError('not-found', `the project has no sample ${id}`, {what: 'sample'});
  if (entry.origin !== 'generated') throw new ToolError('not-generated', 'only generated sounds can be deleted with this tool');
  if (launch.scope.ownOnly && !launch.ledger.some((o) => o.op === 'keep' && o.sample === id)) throw new ToolError('out-of-scope', 'this run may delete only sounds it made');
  const users = clipsOfSample(await sfxDeps.audio.readMix(projectId), id).map((h) => h.clip.id);
  if (users.length) throw new ToolError('in-use', `the sound is used by ${users.length} clip${users.length === 1 ? '' : 's'}; remove those first`, {clips: users});
  try {
    await sfxDeps.audio.deleteSample(projectId, id, ctxOf(launch), {clips: 'refuse'});
  } catch (e) {
    throw toolErrorOf(e);
  }
  launch.ledger.push({op: 'remove', sample: id});
  log('info', 'sfx', 'generated sample deleted', {projectId, trace: launch.trace, sample: id});
  return {removed: {sample: id}};
};
