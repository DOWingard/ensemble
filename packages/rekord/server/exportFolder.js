// Where exported WAV files go. By default: <audio export folder>/<project>/, the audio export
// folder coming from the application's settings (default <workspace>/exports/audio). A folder the
// user names in the export dialog is used as given, but only after the same check as everywhere
// else: it must exist, be a directory, be writable and lie outside the project trees. Nothing
// here creates a folder the user named, and nothing falls back to another folder on its own.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportDir, forbiddenRoots, readSettings, resolveFolders, safeSegment, validateDir } from '@ensemble/settings';
import { logger } from './log.js';

const log = logger('export-folder');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The application's own files: an export folder may not be inside them. */
const APP_FILES = path.basename(path.dirname(ROOT)) === 'packages' ? path.resolve(ROOT, '..', '..') : ROOT;

const settingsNow = () => {
  const r = readSettings();
  if (r.error) log.error('settings unreadable; using the default export folder', { file: r.file, error: r.error });
  return r.settings;
};

/** The default export path for a project, as text for the dialog. Nothing is checked or created. */
export function defaultExportPath(project) {
  return path.join(resolveFolders(settingsNow()).exports.audio.dir, safeSegment(project));
}

/**
 * Decides where an export of `project` goes and whether that folder can be used right now.
 * `dir`: what the dialog's folder field holds (empty or the default path: the default).
 * `useDefault`: ignore a custom audio export folder for this one export.
 * `create`: make the project's subfolder in the default folder (on write; a check leaves no trace
 * beyond the default folder itself, which belongs to the application).
 *
 * @returns {Promise<{ok: true, dir: string, isDefault: boolean} | {ok: false, folder: string, reason: string, code: string, custom: boolean, isDefault: boolean}>}
 */
export async function resolveExportTarget({ project, dir, useDefault = false, create = false }) {
  const base = settingsNow();
  const settings = useDefault ? { ...base, exports: { ...base.exports, audioDir: null } } : base;
  const folders = resolveFolders(settings);
  const defaultPath = path.join(folders.exports.audio.dir, safeSegment(project));
  const typed = typeof dir === 'string' ? dir.trim() : '';
  // The dialog shows the default path; getting it back unchanged means "the default".
  const wantsDefault = useDefault || !typed || path.resolve(typed) === path.resolve(defaultPath) || path.resolve(typed) === path.resolve(defaultExportPath(project));

  if (wantsDefault) {
    const r = await exportDir('audio', { settings, appFiles: APP_FILES });
    if (!r.ok) {
      log.warn('audio export folder refused', { folder: r.dir, custom: r.custom, code: r.code, reason: r.reason, useDefault });
      return { ok: false, folder: r.dir, reason: r.reason, code: r.code, custom: r.custom, isDefault: true };
    }
    const target = path.join(r.dir, safeSegment(project));
    if (create) {
      try {
        fs.mkdirSync(target, { recursive: true });
      } catch (err) {
        log.error('could not create the project subfolder in the export folder', { err, target });
        return { ok: false, folder: r.dir, reason: `the subfolder ${target} could not be created (${err.message})`, code: 'not-creatable', custom: r.custom, isDefault: true };
      }
    }
    return { ok: true, dir: target, isDefault: true };
  }

  const v = await validateDir(typed, { forbidden: forbiddenRoots(folders, { appFiles: APP_FILES }) });
  if (!v.ok) {
    log.warn('export folder from the dialog refused', { folder: typed, code: v.code, reason: v.reason });
    return { ok: false, folder: typed, reason: v.reason, code: v.code, custom: true, isDefault: false };
  }
  return { ok: true, dir: v.path, isDefault: false };
}

/** Writes the WAV without ever overwriting: name.wav, name_2.wav, … Returns the path written. */
export function writeExport(dir, name, body) {
  const stem = name.slice(0, -4);
  for (let i = 1; i < 10_000; i++) {
    const target = path.join(dir, i === 1 ? name : `${stem}_${i}.wav`);
    try {
      // 'wx' fails if the file exists, so two exports racing for a name cannot overwrite each other.
      fs.writeFileSync(target, body, { flag: 'wx' });
      return target;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`too many files named ${stem}_N.wav in ${dir}`);
}
