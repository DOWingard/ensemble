// Where a project's exports go: one subfolder per project below the video export folder from the
// settings (default <workspace>/exports/video). A folder the user chose is checked before every
// export and is never created or silently replaced; the default belongs to the application and
// is created when missing.
import fs from 'node:fs';
import path from 'node:path';
import {defaultSettings, exportDir, readSettings, type ExportDir} from '@ensemble/settings';
import {CONFIG} from '../config';
import {log} from '../log';

/** The application's own files: an export folder may not be inside them. */
const APP_FILES = path.basename(path.dirname(CONFIG.studioDir)) === 'packages' ? path.resolve(CONFIG.studioDir, '..', '..') : CONFIG.studioDir;

export class ExportFolderError extends Error {
  readonly status = 409;
  readonly code = 'export-folder';
  constructor(
    readonly folder: string,
    readonly reason: string,
    readonly custom: boolean,
  ) {
    super(`The video export folder cannot be used: ${reason}`);
    this.name = 'ExportFolderError';
  }
}

/** Checks the video export folder now. `useDefault`: ignore a custom folder for this one export. */
export const checkVideoExportFolder = async (opts: {useDefault?: boolean} = {}): Promise<ExportDir> => {
  const read = readSettings();
  if (read.error) log('error', 'export.folder', 'settings unreadable; using the default export folder', {file: read.file, error: read.error});
  const settings = opts.useDefault ? {...read.settings, exports: {...read.settings.exports, videoDir: null}} : read.settings;
  const r = await exportDir('video', {settings: read.error ? defaultSettings() : settings, appFiles: APP_FILES});
  if (!r.ok) log('warn', 'export.folder', 'video export folder refused', {folder: r.dir, custom: r.custom, code: r.code, reason: r.reason, useDefault: !!opts.useDefault});
  else log('debug', 'export.folder', 'video export folder checked', {folder: r.dir, custom: r.custom, useDefault: !!opts.useDefault});
  return r;
};

/** The checked folder for a project's exports (`<video>/<project id>`), created; throws
 * ExportFolderError when the export folder cannot be used. */
export const projectExportDir = async (projectId: string, opts: {useDefault?: boolean} = {}): Promise<string> => {
  const r = await checkVideoExportFolder(opts);
  if (!r.ok) throw new ExportFolderError(r.dir, r.reason, r.custom);
  const dir = path.join(r.dir, projectId);
  try {
    fs.mkdirSync(dir, {recursive: true});
  } catch (e) {
    log('error', 'export.folder', 'could not create the project subfolder in the export folder', {dir}, e);
    throw new ExportFolderError(r.dir, `the subfolder ${dir} could not be created (${(e as Error).message})`, r.custom);
  }
  return dir;
};

const TMP_RE = /^\.tmp-(\d+)-[a-z0-9]+-/;
/** Whether a process with this id exists (one this user may not signal exists too). */
export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Removes temporary files an interrupted export left in `dir`: only files this application
 * names (`.tmp-<pid>-…`) whose writer is gone. Nothing else in the folder is touched. */
export const removeStaleTemps = (dir: string, keep?: string): void => {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'export.folder', 'could not list the export folder for stale temporary files', {dir}, e);
    return;
  }
  for (const name of names) {
    const m = TMP_RE.exec(name);
    if (!m || path.join(dir, name) === keep) continue;
    const pid = Number(m[1]);
    // Exports of one project never overlap in this process, so its own leftovers are stale too.
    if (pid !== process.pid && processAlive(pid)) continue;
    try {
      fs.rmSync(path.join(dir, name), {force: true});
      log('info', 'export.folder', 'removed a stale temporary export file', {dir, name});
    } catch (e) {
      log('warn', 'export.folder', 'could not remove a stale temporary export file', {dir, name}, e);
    }
  }
};

/** Copies `src` to `dest` through a temporary sibling and a rename, so a reader never sees half a file. */
export const copyAtomic = (src: string, dest: string): void => {
  const tmp = path.join(path.dirname(dest), `.tmp-${process.pid}-${Date.now().toString(36)}-${path.basename(dest)}`);
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
};
