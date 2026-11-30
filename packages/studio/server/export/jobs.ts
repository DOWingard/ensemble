// Exports run as server jobs: the request that starts one returns at once, and progress and the
// outcome reach the client over the socket ('export' events) and in the project view, so a reloaded
// page still shows a running export and its end is never tied to one long HTTP request staying open.
//
// A finished export is then stored as the project's episode in the Channelverse, whichever folder
// the MP4 itself went to. That happens after the export's result is out, so it can neither fail
// the export nor hold its result back.
import type {ExportJob, ExportResult} from '../../shared/types';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {conflict} from '../projects/errors';
import {renderFull} from '../render/full';
import {registerEpisode} from './episode';
import {ExportFolderError, checkVideoExportFolder} from './folder';

/** Progress broadcasts at most this often (the render reports every frame). */
const PROGRESS_INTERVAL_MS = 500;

const jobs = new Map<string, ExportJob>();
/** Every export still at work, its episode included, by project. */
const working = new Map<string, Promise<void>>();

/** What an export job does its work with, replaceable in tests (no test renders a video). Both
 * are looked up when called: the modules they come from load the project store, which loads this one. */
export const exportDeps = {
  render: (...a: Parameters<typeof renderFull>): ReturnType<typeof renderFull> => renderFull(...a),
  episode: (...a: Parameters<typeof registerEpisode>): ReturnType<typeof registerEpisode> => registerEpisode(...a),
};

/** Resolves when the export of a project has ended and its episode has been stored or given up on
 * (tests, shutdown). At once when none is running. */
export const exportSettled = (projectId: string): Promise<void> => working.get(projectId) ?? Promise.resolve();

/** The export running for a project, or null. */
export const exportJob = (projectId: string): ExportJob | null => jobs.get(projectId) ?? null;

/** Starts an MP4 export in the background and returns its job; 409 when one is already running.
 * The export folder is checked first, before any work: when it cannot be used nothing starts and
 * an ExportFolderError says why. */
export const startExport = async (projectId: string, opts: {useDefaultFolder?: boolean} = {}): Promise<ExportJob> => {
  const running = jobs.get(projectId);
  if (running) {
    log('info', 'export.job', 'export refused: another is running', {projectId, since: running.startedAt});
    throw conflict('An MP4 export is already running');
  }
  const folder = await checkVideoExportFolder({useDefault: opts.useDefaultFolder});
  if (!folder.ok) throw new ExportFolderError(folder.dir, folder.reason, folder.custom);
  // Another request may have started an export while the folder was being checked.
  if (jobs.has(projectId)) throw conflict('An MP4 export is already running');
  const trace = traceId('export');
  const t0 = performance.now();
  let job: ExportJob = {startedAt: new Date().toISOString()};
  jobs.set(projectId, job);
  let lastSent = 0;
  const publish = (next: Partial<ExportJob>, force: boolean) => {
    job = {...job, ...next};
    jobs.set(projectId, job);
    const now = performance.now();
    if (!force && now - lastSent < PROGRESS_INTERVAL_MS) return;
    lastSent = now;
    broadcast(projectId, {type: 'export', projectId, job});
  };
  publish({}, true);
  log('info', 'export.job', 'export started', {trace, projectId, folder: folder.dir, customFolder: folder.custom, useDefaultFolder: !!opts.useDefaultFolder});

  const work = (async () => {
    let result: ExportResult;
    try {
      const out = await exportDeps.render(projectId, {
        onStage: (stage) => {
          log('debug', 'export.job', 'export stage', {trace, projectId, stage});
          // Progress belongs to a stage; the next stage starts without one.
          publish({stage, progress: undefined}, true);
        },
        onProgress: (progress) => publish({progress: Math.round(progress * 1000) / 1000}, progress >= 1),
      }, {useDefaultFolder: opts.useDefaultFolder});
      result = {ok: true, path: out.path, warnings: out.warnings};
      log('info', 'export.job', 'export finished', {trace, projectId, path: out.path, warnings: out.warnings, ms: Math.round(performance.now() - t0)});
    } catch (e) {
      const error = String((e as Error)?.message ?? e).slice(0, 4000);
      result = {ok: false, error};
      log('error', 'export.job', 'export failed', {trace, projectId, ms: Math.round(performance.now() - t0)}, e);
    }
    jobs.delete(projectId);
    broadcast(projectId, {type: 'export', projectId, job: null, result});
    // The export is over for the creator; the episode follows and reports for itself.
    if (result.ok) await exportDeps.episode(projectId, result.path, trace);
  })()
    .catch((e) => log('error', 'export.job', 'the export job ended with an error of its own', {trace, projectId}, e))
    .finally(() => {
      if (working.get(projectId) === work) working.delete(projectId);
    });
  working.set(projectId, work);

  return job;
};
