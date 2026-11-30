// The channel a style describes: its kind (explainer, storytelling or hybrid), guidance for the
// director on which stack suits which kind of scene, and the story bible. The stacks a channel's
// scenes may use follow from its kind alone (stacksOf), lead stack first. Every reader of "which
// stacks may this project use" goes through here: a project reads its own pinned style, so
// changing the profile's channel never changes an existing project.
import fs from 'node:fs';
import type express from 'express';
import {validateStyle} from 'channel-stack/style/index.mjs';
import {CHANNEL_TYPES, DEFAULT_STACK, PROJECT_VISUALS, STACK_IDS, STACKS, stacksOf, type ChannelBible, type ChannelBrief, type ChannelInfo, type ChannelType, type ProjectVisuals, type StackId} from '../shared/types';
import {CONFIG} from './config';
import {log} from './log';
import {badRequest} from './projects/errors';
import type {RouteKit} from './routeKit';
import {styleFileOf} from './style';

const explainerChannel = (): ChannelInfo => ({
  type: 'explainer',
  stacks: stacksOf('explainer'),
  guidance: '',
  bible: {cast: '', places: '', props: '', world: ''},
});

/** A channel that cannot be used as its style states it (strict reads only). */
export class ChannelError extends Error {
  status = 422;
}

type Read = {
  /** What a reader gets: the style's channel, or the explainer-only channel when it has none. */
  info: ChannelInfo;
  /** Why the style's own channel could not be used as stated; null when it was. */
  problem: string | null;
};

/** One entry per style file, valid while the file's mtime and size are unchanged. A missing file
 * is remembered too, so its error is logged once until it appears. */
const cache = new Map<string, {mtimeMs: number; size: number; read: Read}>();

const copy = (c: ChannelInfo): ChannelInfo => ({...c, stacks: [...c.stacks], bible: {...c.bible}});

const fallback = (file: string, problem: string, error?: unknown): Read => {
  log('error', 'channel', 'style unreadable or without a valid channel; explainer-only is used', {file, problem}, error ?? new Error(problem));
  return {info: explainerChannel(), problem};
};

const readChannel = (file: string): Read => {
  let style: unknown;
  try {
    style = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback(file, `the style cannot be read: ${(e as Error).message}`, e);
  }
  // The format's own rules (schema and channel rules); only the channel group's problems matter here.
  const problems = validateStyle(style).problems.filter((p) => p.path === 'channel' || p.path.startsWith('channel.') || p.path === '(the file)');
  if (problems.length) return fallback(file, `the channel group is not valid: ${problems.map((p) => `${p.path} ${p.message}`).join('; ')}`);

  const raw = (style as {channel: {type: string; guidance: string; bible: ChannelBible}}).channel;
  // The format guarantees a valid group; the studio's own list decides what it can build.
  const type = (CHANNEL_TYPES as readonly string[]).includes(raw.type) ? (raw.type as ChannelType) : null;
  if (!type) return fallback(file, `channel.type "${raw.type}" is not a kind of channel this studio knows (${CHANNEL_TYPES.join(', ')})`);
  const info: ChannelInfo = {type, stacks: stacksOf(type), guidance: raw.guidance, bible: {cast: raw.bible.cast, places: raw.bible.places, props: raw.bible.props, world: raw.bible.world}};
  return {info, problem: null};
};

/**
 * The channel of a style file, cached by (path, mtime, size). Never throws by default: a style that
 * cannot be read or has no valid channel group describes the explainer-only channel (logged once
 * per state of the file). With `strict`, it throws a ChannelError instead: a build must not run on
 * a channel other than the one its style states.
 */
export const channelOfStyle = (styleFile: string, opts: {strict?: boolean} = {}): ChannelInfo => {
  let stat: {mtimeMs: number; size: number};
  try {
    const s = fs.statSync(styleFile);
    stat = {mtimeMs: s.mtimeMs, size: s.size};
  } catch {
    stat = {mtimeMs: -1, size: -1};
  }
  const hit = cache.get(styleFile);
  const cached = Boolean(hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size);
  let read: Read;
  if (hit && cached) read = hit.read;
  else {
    read = stat.size < 0 ? fallback(styleFile, 'the style file does not exist') : readChannel(styleFile);
    cache.set(styleFile, {...stat, read});
  }
  log('debug', 'channel', 'channel read', {file: styleFile, type: read.info.type, stacks: read.info.stacks, cached});
  if (opts.strict && read.problem) throw new ChannelError(`the channel of the style ${styleFile} cannot be used: ${read.problem}`);
  return copy(read.info);
};

/** The channel of a project: the one its pinned style describes. */
export const projectChannel = (projectDir: string, opts: {strict?: boolean} = {}): ChannelInfo => channelOfStyle(styleFileOf(projectDir), opts);

/** The channel of the active profile: what a new project starts with. */
export const profileChannel = (): ChannelInfo => channelOfStyle(CONFIG.styleFile);

/** The parts of a channel that decide how scenes are built: its type and the stacks that follow from it. */
export const briefOf = (c: ChannelInfo): ChannelBrief => ({type: c.type, stacks: stacksOf(c.type)});

/** What GET /channel answers: the profile channel's brief and the label of every stack. */
export type ChannelView = ChannelBrief & {labels: Record<StackId, string>};

export const channelView = (c: ChannelInfo): ChannelView => ({
  ...briefOf(c),
  labels: Object.fromEntries(STACK_IDS.map((id) => [id, STACKS[id].label])) as Record<StackId, string>,
});

export type NewProjectOptions = {mode: 'auto' | 'quantitative'; visuals: ProjectVisuals | undefined; fillAudioFx: boolean};

const FILL_ON: readonly unknown[] = [true, '1', 'true'];
const FILL_OFF: readonly unknown[] = [undefined, null, false, '', '0', 'false'];

/**
 * What a new project starts with, from a request body and the channel of the profile it is made
 * in; throws a 400 on a value it cannot take. A quantitative project is all math scenes, so a
 * channel without that stack cannot have one. Visuals choose between 2D and 3D for math scenes,
 * so they are kept only for an auto project of a channel that has them.
 * fillAudioFx is a flag a form sends as "1"/"0" and a bridge call as a boolean.
 */
export const newProjectOptions = (body: Record<string, unknown>, channel: {stacks: readonly StackId[]}): NewProjectOptions => {
  const mode = body.mode === undefined || body.mode === '' ? 'auto' : body.mode;
  if (mode !== 'auto' && mode !== 'quantitative') throw badRequest('mode must be "auto" or "quantitative"');
  const math = channel.stacks.includes(DEFAULT_STACK);
  if (mode === 'quantitative' && !math) {
    log('warn', 'channel', 'a quantitative project was asked for on a channel without the math stack', {stacks: channel.stacks});
    throw badRequest(`mode "quantitative" needs the ${DEFAULT_STACK} stack, which this profile's style does not use`);
  }
  const rawVisuals = body.visuals === undefined || body.visuals === '' ? '2d' : body.visuals;
  if (!(PROJECT_VISUALS as readonly unknown[]).includes(rawVisuals)) throw badRequest(`visuals must be one of ${PROJECT_VISUALS.join(', ')}`);
  if (!FILL_ON.includes(body.fillAudioFx) && !FILL_OFF.includes(body.fillAudioFx)) throw badRequest('fillAudioFx must be true or false');
  return {mode, visuals: mode === 'auto' && math ? (rawVisuals as ProjectVisuals) : undefined, fillAudioFx: FILL_ON.includes(body.fillAudioFx)};
};

/** The channel's HTTP routes; the API router mounts them with one call. */
export function mountChannelRoutes(r: express.Router, kit: RouteKit): void {
  r.get('/channel', kit.h('GET /channel', () => channelView(profileChannel())));
}
