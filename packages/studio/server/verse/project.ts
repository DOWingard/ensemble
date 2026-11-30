// The Channelverse as a project. The profile's shared characters, props and sets live in one
// folder laid out like a project (shared/ for the entries, scenes/ for their generated pages), so
// everything that works on a project folder works on it: the chat, the history and undo, the
// check, the stills, the agent's command line. It is reached under a reserved id and is made on
// first use, whichever route or socket reaches it first.
//
// It differs from a project in what it lacks: no recording, no build, no save point, no export,
// and no style copy: it is drawn with the profile's style as it is now. Its one narration beat is
// a stand-in a few seconds long, which gives the pages a length.
import fs from 'node:fs/promises';
import path from 'node:path';
import {VERSE_ID, type Project, type VoiceTimings} from '../../shared/types';
import {CONFIG} from '../config';
import {ensureHistory} from '../history';
import {log} from '../log';
import {refreshProjectDocs} from '../projects/scaffold';
import {loadProject, styleCanvas, updateProject} from '../projects/store';
import {adapters} from './adapters';

export const VERSE_NAME = 'Channelverse';
/** The instructions its agents read, in the prompts folder. */
export const VERSE_DOC = 'verse-CLAUDE.md';
/** How long a page plays in the preview, in seconds (the stand-in beat; the timeline adds a tail). */
const PAGE_SECONDS = 3.4;
const TIMINGS: VoiceTimings = {audio: {file: '', duration: PAGE_SECONDS}, beats: [{index: 0, start: 0, end: PAGE_SECONDS, text: ''}], words: []};

const exists = (file: string) => fs.access(file).then(() => true, () => false);

let ready: {dir: string; done: Promise<string>} | null = null;

const create = async (dir: string): Promise<string> => {
  const t0 = performance.now();
  try {
    for (const a of adapters()) for (const d of a.dirs) await fs.mkdir(path.join(dir, d), {recursive: true});
    await fs.mkdir(path.join(dir, 'voice'), {recursive: true});
  } catch (e) {
    log('error', 'verse', 'the Channelverse folder is not writable', {dir}, e);
    throw e;
  }
  const file = path.join(dir, 'project.json');
  let made = false;
  if (!(await exists(file))) {
    const canvas = await styleCanvas();
    const now = new Date().toISOString();
    // Quantitative: it has no treatment and no designs.
    const project: Project = {version: 1, id: VERSE_ID, name: VERSE_NAME, createdAt: now, updatedAt: now, fps: canvas.fps, width: canvas.width, height: canvas.height, audio: null, brief: '', mode: 'quantitative', build: {state: 'done'}, scenes: [], timeline: {slots: []}, agent: {sessionId: null, sessionStartedAt: null}, exports: {}};
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(project, null, 2) + '\n');
      await fs.rename(tmp, file);
    } catch (e) {
      await fs.rm(tmp, {force: true}).catch(() => undefined);
      log('error', 'verse', 'the Channelverse could not be created', {dir}, e);
      throw e;
    }
    made = true;
  }
  const timings = path.join(dir, 'voice', 'timings.json');
  if (!(await exists(timings))) await fs.writeFile(timings, JSON.stringify(TIMINGS, null, 2) + '\n');
  // A project.json that is there but unusable must be seen now, not by the first reader.
  const project = await loadProject(VERSE_ID);
  // Its pages are drawn on the canvas of the profile's style, whichever style that is now.
  try {
    const canvas = await styleCanvas();
    if (project.fps !== canvas.fps || project.width !== canvas.width || project.height !== canvas.height) {
      await updateProject(VERSE_ID, (p) => {
        p.fps = canvas.fps;
        p.width = canvas.width;
        p.height = canvas.height;
      });
      log('info', 'verse', "the canvas of the Channelverse follows the profile's style", {dir, from: {fps: project.fps, width: project.width, height: project.height}, to: canvas});
    }
  } catch (e) {
    log('warn', 'verse', "the profile's style could not be read for its canvas; the Channelverse keeps the canvas it has", {dir, styleFile: CONFIG.styleFile}, e);
  }
  try {
    await refreshProjectDocs(dir, {id: VERSE_ID, name: VERSE_NAME}, {template: VERSE_DOC, styleFile: CONFIG.styleFile});
  } catch (e) {
    log('error', 'verse', 'the documents the Channelverse agents read could not be written; they follow at the next start', {dir}, e);
  }
  try {
    await ensureHistory(dir);
  } catch (e) {
    log('error', 'verse', 'the Channelverse history could not be opened; undo is unavailable until it can be', {dir}, e);
  }
  log(made ? 'info' : 'debug', 'verse', made ? 'Channelverse created' : 'Channelverse ready', {dir, ms: Math.round(performance.now() - t0)});
  return dir;
};

/**
 * Makes sure the profile's Channelverse exists as a project (folder, project.json, the stand-in
 * beat, the documents its agents read, its history) and returns its folder. Safe to call often:
 * the work is done once per run and again only when project.json has gone.
 */
export const ensureVerse = async (): Promise<string> => {
  const dir = CONFIG.verseDir;
  if (ready?.dir === dir && (await exists(path.join(dir, 'project.json')))) return ready.done;
  const done = create(dir);
  ready = {dir, done};
  try {
    return await done;
  } catch (e) {
    if (ready?.done === done) ready = null;
    throw e;
  }
};
