// The bundler, given no folder to write to, makes one under the system's temporary folder and
// leaves it there (about 50 MB each). On most Linux desktops that folder is held in memory and is
// only emptied by a restart, so a script that bundles, renders and exits must take its bundle with
// it: left alone, every run costs memory until the folder's quota stops all writing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The name the bundler gives the folders it makes. */
export const TEMP_BUNDLE_PREFIX = 'remotion-webpack-bundle-';

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * Removes a bundle folder the bundler made for this run. Only a folder of the bundler's own naming,
 * directly inside the temporary folder, is removed: a folder the caller chose, or any other path,
 * is left in place, so a wrong argument can delete nothing.
 * @param {string | null | undefined} dir what `bundle()` returned (null when no bundle was made)
 * @param {(level: string, message: string, extra?: object, error?: unknown) => void} log
 * @param {string} [tmpDir] the temporary folder (for tests)
 * @returns {boolean} whether a folder was removed
 */
export function removeTempBundle(dir, log, tmpDir = os.tmpdir()) {
  if (!dir) return false;
  const full = path.resolve(dir);
  if (!fs.existsSync(full)) {
    log('debug', 'no bundle folder to remove', {dir: full});
    return false;
  }
  if (real(path.dirname(full)) !== real(tmpDir) || !path.basename(full).startsWith(TEMP_BUNDLE_PREFIX)) {
    log('warn', 'the bundle folder is not one the bundler made in the temporary folder; it is left in place', {dir: full, tmpDir});
    return false;
  }
  try {
    // Links inside it (the equation renderer placed beside the page) are removed as links.
    fs.rmSync(full, {recursive: true, force: true});
    log('debug', 'bundle folder removed', {dir: full});
    return true;
  } catch (e) {
    log('warn', 'the bundle folder could not be removed; it stays in the temporary folder until a restart', {dir: full}, e);
    return false;
  }
}
