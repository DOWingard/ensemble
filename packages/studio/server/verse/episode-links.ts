// Which Channelverse entries an exported video uses.
//
// Two things must both hold for an entry to be linked from a video's episode:
//
//   1. the video draws it: a scene placed in the scenes channel reaches one of the entry's own
//      files through its imports. A scene that is in the project but not placed is not in the
//      video, and neither is an asset no placed scene imports.
//   2. it is the Channelverse's: the project holds it in common with the Channelverse, by its own
//      record of that (.studio/verse-base.json): it took the entry (the build copied it from its
//      pin, or its agent took it), or it made the entry and a Save gave it.
//
// The build's pin is not asked: it holds every entry the build was allowed to reuse, which says
// nothing about what the video ended up drawing. What the build did take from the pin is in the
// project's record, which is what (2) reads.
import type {EpisodeLink, SceneId} from '../../shared/types';
import {diskTree} from '../build/closure';
import {CONFIG} from '../config';
import {log} from '../log';
import {adapterFor} from './adapters';
import {sceneReach} from './assets';
import {readRegistry} from './registry';
import {projectCandidates, readBase} from './writeback';

/**
 * The entries the placed scenes of the project in `dir` use, by id. Each is described in the
 * Channelverse's own words when it still holds the entry in the same form, else as the project
 * knows it. Throws when the project's files cannot be read.
 */
export const episodeLinks = (dir: string, placed: readonly SceneId[]): EpisodeLink[] => {
  const t0 = performance.now();
  const base = readBase(dir);
  const common = new Set([...base.shared, ...base.reused]);
  if (!common.size || !placed.length) {
    log('debug', 'episodes', 'the video shares nothing with the Channelverse', {dir, shared: common.size, placed: placed.length});
    return [];
  }
  const taken = new Set(base.reused);
  const reached = new Set<string>();
  for (const files of sceneReach(dir, diskTree(dir), placed).values()) for (const f of files) reached.add(f);

  let live = new Map<string, {category: string; description: string; kind?: EpisodeLink['kind']; stack: string; form: string}>();
  try {
    live = new Map(readRegistry(CONFIG.verseDir).entries.map((e) => [e.id, e]));
  } catch (e) {
    log('warn', 'episodes', 'the Channelverse registry is unusable; the entries the video uses are described as the project knows them', {dir}, e);
  }

  const links: EpisodeLink[] = [];
  const unused: string[] = [];
  for (const c of projectCandidates(dir)) {
    if (!common.has(c.id)) continue;
    const a = adapterFor(c.stack);
    if (!a) continue;
    if (!a.filesOf(c).some((f) => reached.has(f))) {
      unused.push(c.id);
      continue;
    }
    const entry = live.get(c.id);
    const same = entry && entry.stack === c.stack && entry.form === c.form ? entry : null;
    const kind = same ? same.kind : c.kind;
    links.push({
      id: c.id,
      category: same?.category ?? c.category,
      stack: c.stack,
      form: c.form,
      ...(kind ? {kind} : {}),
      description: same?.description || c.description,
      version: c.closure.version,
      origin: taken.has(c.id) ? 'taken' : 'given',
    });
  }
  log('info', 'episodes', 'the Channelverse entries the video uses were worked out', {dir, placed: placed.length, shared: common.size, used: links.map((l) => l.id), sharedButNotDrawn: unused, ms: Math.round(performance.now() - t0)});
  return links;
};
