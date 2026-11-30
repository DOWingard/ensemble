// Watches scenes/, shared/, voice/timings.json and the style copy of open projects; emits
// 'sources-changed'.
// Bursts of writes (an agent's multi-edit, an undo) are debounced into one event per project,
// and scene changes re-sync the scene library before the event goes out. The story files of an
// auto build (treatment.json, design/) are watched separately: they never affect pixels, but a
// change (by the chat agent during review) is broadcast as a fresh review state.
import path from 'node:path';
import chokidar, {type FSWatcher} from 'chokidar';
import {broadcastReview} from '../build/review';
import {bus} from '../events';
import {broadcast} from '../hub';
import {log} from '../log';
import {STYLE_SNAPSHOT, snapshotFile, styleHash} from '../style';
import {assetsChanged} from '../verse/assets';
import {projectDir, syncScenesFromDisk} from './store';

const DEBOUNCE_MS = 300;

type Watch = {watcher: FSWatcher; story: FSWatcher; dir: string; pending: Set<string>; timer: NodeJS.Timeout | null; flushing: Promise<void> | null};
const watches = new Map<string, Watch>();

// Editor/tool temp files: vim swap + its 4913 probe, emacs locks/autosaves, backup suffixes,
// atomic-write temp names ("x.tsx.tmp.123"), OS metadata.
const TEMP_NAME = /(^\.|~$|\.sw[a-p]$|^4913$|^#.*#$|\.tmp(\.|$)|\.bak$|\.orig$|\.part$|^\.DS_Store$)/;

const relOf = (dir: string, p: string) => path.relative(dir, p).split(path.sep).join('/');

/** True for paths the watcher must skip. The roots themselves are never ignored. */
const ignoredFor = (dir: string) => (p: string) => {
  const rel = relOf(dir, p);
  if (rel === '' || rel === 'scenes' || rel === 'shared' || rel === 'voice' || rel === STYLE_SNAPSHOT) return false;
  if (rel.startsWith('voice/')) return rel !== 'voice/timings.json';
  if (rel.split('/').includes('node_modules')) return true;
  return TEMP_NAME.test(path.basename(p));
};

const flush = async (id: string, w: Watch) => {
  w.timer = null;
  const files = [...w.pending].sort();
  w.pending.clear();
  if (!files.length) return;
  log('debug', 'watch', 'project sources changed', {id, files});
  if (files.some((f) => f.startsWith('scenes/'))) {
    try {
      await syncScenesFromDisk(id);
    } catch (e) {
      log('error', 'watch', 'scene library sync failed after a change; emitting the change anyway', {id, files}, e);
    }
  }
  if (files.includes(STYLE_SNAPSHOT)) {
    // An open page holds the style it was loaded with; it reloads when told the project's has changed.
    try {
      const hash = styleHash(snapshotFile(w.dir));
      log('info', 'watch', 'project style changed', {id, hash: hash.slice(0, 12)});
      broadcast(id, {type: 'style-changed', hash});
    } catch (e) {
      log('error', 'watch', 'the project style changed but cannot be read; open pages keep the style they have', {id}, e);
    }
  }
  // What the project made (shared/) and which scenes use it (scenes/) is what the Assets tab lists.
  if (files.some((f) => f.startsWith('shared/') || f.startsWith('scenes/'))) assetsChanged(id);
  try {
    bus.emitEvent('sources-changed', {projectId: id, files});
  } catch (e) {
    log('error', 'watch', 'a sources-changed listener threw', {id, files}, e);
  }
};

const schedule = (id: string, w: Watch, rel: string) => {
  w.pending.add(rel);
  if (w.timer) clearTimeout(w.timer);
  w.timer = setTimeout(() => {
    // Flushes never overlap: a burst arriving mid-flush is flushed right after it.
    const run = async () => {
      if (w.flushing) await w.flushing;
      w.flushing = flush(id, w).finally(() => (w.flushing = null));
      await w.flushing;
    };
    void run();
  }, DEBOUNCE_MS);
};

export const watchProject = (id: string): void => {
  if (watches.has(id)) return;
  let dir: string;
  try {
    dir = projectDir(id);
  } catch (e) {
    log('error', 'watch', 'refusing to watch an invalid project id', {id}, e);
    return;
  }
  const roots = ['scenes', 'shared', 'voice', STYLE_SNAPSHOT].map((d) => path.join(dir, d));
  const watcher = chokidar.watch(roots, {
    ignoreInitial: true,
    ignored: ignoredFor(dir),
    // Agents write whole files quickly; a short stability window avoids reading half-written files.
    awaitWriteFinish: {stabilityThreshold: 80, pollInterval: 20},
  });
  const story = chokidar.watch([path.join(dir, 'treatment.json'), path.join(dir, 'design')], {
    ignoreInitial: true,
    ignored: (p: string) => TEMP_NAME.test(path.basename(p)),
    awaitWriteFinish: {stabilityThreshold: 80, pollInterval: 20},
  });
  story
    .on('all', (kind, p) => {
      const rel = relOf(dir, p);
      log('debug', 'watch', 'story file event', {id, kind, file: rel});
      broadcastReview(id, DEBOUNCE_MS);
      // The treatment says what each asset is and gives a place its geometry.
      if (rel === 'treatment.json') assetsChanged(id);
    })
    .on('error', (e) => log('error', 'watch', 'story watcher error', {id}, e));
  const w: Watch = {watcher, story, dir, pending: new Set(), timer: null, flushing: null};
  watches.set(id, w);
  const onPath = (kind: string) => (p: string) => {
    const rel = relOf(dir, p);
    // Root folders appearing/disappearing are not source changes; files inside them are.
    if (rel === 'scenes' || rel === 'shared' || rel === 'voice') return;
    log('debug', 'watch', 'fs event', {id, kind, file: rel});
    schedule(id, w, rel);
  };
  watcher
    .on('add', onPath('add'))
    .on('change', onPath('change'))
    .on('unlink', onPath('unlink'))
    .on('addDir', onPath('addDir'))
    .on('unlinkDir', onPath('unlinkDir'))
    .on('error', (e) => log('error', 'watch', 'watcher error', {id}, e))
    .on('ready', () => log('info', 'watch', 'watching project sources', {id, roots: ['scenes/', 'shared/', 'voice/timings.json', STYLE_SNAPSHOT]}));
  // Files may have changed while the studio was not running.
  syncScenesFromDisk(id).catch((e) => log('error', 'watch', 'initial scene library sync failed', {id}, e));
};

export const unwatchProject = async (id: string): Promise<void> => {
  const w = watches.get(id);
  if (!w) return;
  watches.delete(id);
  if (w.timer) clearTimeout(w.timer);
  try {
    await Promise.all([w.watcher.close(), w.story.close()]);
    log('info', 'watch', 'stopped watching project', {id});
  } catch (e) {
    log('warn', 'watch', 'error while closing a watcher', {id}, e);
  }
};

export const unwatchAll = async (): Promise<void> => {
  await Promise.all([...watches.keys()].map((id) => unwatchProject(id)));
};

/** Project ids currently watched. */
export const watchedProjects = (): string[] => [...watches.keys()];
