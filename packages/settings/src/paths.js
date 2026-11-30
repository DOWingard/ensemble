// Where Ensemble keeps things. Everything here is derived from the environment and the desktop's
// own configuration, so the main process and both servers agree without passing paths around.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Expands a leading `~` or `~/`. Other forms (`~user`) are left alone. */
export const expandHome = (/** @type {string} */ p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

const configHome = (/** @type {NodeJS.ProcessEnv} */ env) => (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'));

/** The hidden application data folder: settings, style profiles, logs, app-owned tools. */
export const appDataDir = (env = process.env) => (env.ENSEMBLE_APP_DATA ? path.resolve(expandHome(env.ENSEMBLE_APP_DATA)) : path.join(configHome(env), 'Ensemble'));
export const settingsFile = (env = process.env) => path.join(appDataDir(env), 'settings.json');
export const logsDir = (env = process.env) => path.join(appDataDir(env), 'logs');
export const profilesDir = (env = process.env) => path.join(appDataDir(env), 'profiles');

/**
 * The desktop's Documents folder, from the XDG user-dirs file (so it is right on localised
 * systems, where the folder is not called "Documents"). Falls back to ~/Documents.
 */
export const documentsDir = (env = process.env) => {
  const fallback = path.join(os.homedir(), 'Documents');
  let text;
  try {
    text = fs.readFileSync(path.join(configHome(env), 'user-dirs.dirs'), 'utf8');
  } catch {
    return fallback;
  }
  const m = /^\s*XDG_DOCUMENTS_DIR\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text);
  if (!m) return fallback;
  const value = m[1].replace(/\\(.)/g, '$1').replace(/^\$HOME(?=\/|$)/, os.homedir());
  // The spec allows only absolute paths or $HOME-relative ones; a value equal to $HOME means "unset".
  if (!path.isAbsolute(value) || path.resolve(value) === os.homedir()) return fallback;
  return path.resolve(value);
};
