// "Discard unsaved changes". A saved project returns to its last save. A draft (a project that
// was never saved) is removed with everything made in it: whatever is still working in its folder
// is stopped first, so nothing writes into a folder that is going away or brings it back.
import fs from 'node:fs/promises';
import {stopAgent} from '../agent/chat';
import {terminateClaudeIn} from '../agent/claude';
import {cancelBuild} from '../build/pipeline';
import {cancelSound} from '../build/sound';
import {terminateChildrenIn} from '../children';
import {exportJob} from '../export/jobs';
import {log} from '../log';
import {listJobs, stopGeneration} from '../promo/generate';
import {forgetProject as forgetRenders} from '../render/queue';
import {conflict} from './errors';
import {broadcastView, discardChanges, forgetProject, loadProject, projectDir, syncScenesFromDisk, syncStyleRecord} from './store';
import {unwatchProject} from './watch';

const exists = (file: string) => fs.access(file).then(() => true, () => false);

/** Stops everything working in a draft's folder, then removes the folder. A step that fails is
 * logged and the removal goes on; only a folder that cannot be removed fails the call. */
const deleteDraft = async (id: string): Promise<void> => {
  const dir = projectDir(id);
  const t0 = performance.now();
  const step = async (name: string, fn: () => Promise<unknown> | unknown) => {
    try {
      await fn();
    } catch (e) {
      log('error', 'discard', `could not ${name} of the draft being removed; continuing`, {id}, e);
    }
  };
  await step('cancel the build', () => cancelBuild(id));
  await step('stop the agent', () => stopAgent(id));
  await step('stop the Shorts and thumbnail jobs', () => {
    for (const job of listJobs(id)) if (job.state === 'running') stopGeneration(id, job.id);
  });
  await step('terminate the agent processes', () => terminateClaudeIn(dir));
  await step('terminate the tool processes', () => terminateChildrenIn(dir));
  await step('stop watching the files', () => unwatchProject(id));
  await step('stop the renders', () => forgetRenders(id));
  forgetProject(id);
  try {
    await fs.rm(dir, {recursive: true, force: true, maxRetries: 3, retryDelay: 200});
  } catch (e) {
    log('error', 'discard', 'the draft folder could not be removed', {id, dir}, e);
    throw new Error(`the project folder could not be removed: ${(e as Error).message}`);
  }
  // Something that was finishing as it was stopped may have written once more.
  setTimeout(() => {
    void exists(dir).then(async (back) => {
      if (!back) return;
      log('warn', 'discard', 'the removed draft folder came back; removing it again', {id, dir});
      await fs.rm(dir, {recursive: true, force: true}).catch((e) => log('error', 'discard', 'the draft folder could not be removed the second time', {id, dir}, e));
    });
  }, 2000).unref();
  log('info', 'discard', 'draft removed', {id, ms: Math.round(performance.now() - t0)});
};

/** Discards what was not saved. `deleted` says the project itself is gone (it was a draft). */
export const discardProject = async (id: string): Promise<{deleted: boolean; files: number; skipped: number}> => {
  const project = await loadProject(id);
  if (exportJob(id)) throw conflict('an MP4 export of this project is running; wait for it to finish');
  if (project.draft) {
    await deleteDraft(id);
    return {deleted: true, files: 0, skipped: 0};
  }
  // A sound stage running on its own would keep placing sounds into the mix that is being put
  // back. (A draft's stage is stopped with its build; while a build runs the discard below is
  // refused, and its sound stage is left alone.)
  if (project.build.state === 'done') await cancelSound(id, 'discard').catch((e) => log('error', 'discard', 'could not stop the sound stage before discarding; continuing', {id}, e));
  const out = await discardChanges(id);
  await syncStyleRecord(id).catch((e) => log('warn', 'discard', 'could not bring the style record in line after the discard', {id}, e));
  await syncScenesFromDisk(id);
  await broadcastView(id);
  return {deleted: false, ...out};
};
