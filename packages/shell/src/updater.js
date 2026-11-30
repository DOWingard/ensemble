// Updates for the AppImage, from the releases of the GitHub repository the package was built for.
// Nothing is downloaded without the user asking: a new version is announced on Home, the user
// presses Download, and it is installed when the application quits. Other installs (a clone, the
// distribution's package) are updated by their own means and this module stays out of the way.
import fs from 'node:fs';
import path from 'node:path';
import {app} from 'electron';

/**
 * @param {{
 *   log: import('./log.js').Log,
 *   notify: (notices: {id: string, level: 'info' | 'warn' | 'error', text: string, action?: {id: string, label: string}}[]) => void,
 * }} o
 */
export const createUpdater = ({log, notify}) => {
  /** @type {import('electron-updater').AppUpdater | null} */
  let updater = null;
  let downloading = false;
  const say = (/** @type {string} */ text, /** @type {'info' | 'warn'} */ level = 'info', /** @type {{id: string, label: string} | undefined} */ action = undefined) => notify([{id: 'update', level, text, ...(action ? {action} : {})}]);

  /** Why this run does not look for updates, or null when it should. */
  const unavailable = () => {
    if (!app.isPackaged) return 'running from a clone';
    if (!process.env.APPIMAGE) return 'not an AppImage: the package manager updates this install';
    if (!fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return 'this build names no update source';
    return null;
  };

  const start = async () => {
    const reason = unavailable();
    if (reason) {
      log('info', 'updater', 'not checking for updates', {reason});
      return {checking: false, reason};
    }
    try {
      const {default: electronUpdater} = await import('electron-updater');
      updater = electronUpdater.autoUpdater;
    } catch (e) {
      log('error', 'updater', 'the update module could not be loaded; this run does not check for updates', {}, e);
      return {checking: false, reason: 'the update module is missing'};
    }
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    updater.logger = {
      info: (/** @type {unknown} */ m) => log('debug', 'updater', String(m)),
      warn: (/** @type {unknown} */ m) => log('warn', 'updater', String(m)),
      error: (/** @type {unknown} */ m) => log('warn', 'updater', String(m)),
      debug: (/** @type {unknown} */ m) => log('debug', 'updater', String(m)),
    };
    updater.on('update-available', (info) => {
      log('info', 'updater', 'a new version is available', {version: info.version, current: app.getVersion()});
      say(`Ensemble ${info.version} is available (this is ${app.getVersion()}).`, 'info', {id: 'update:download', label: 'Download'});
    });
    updater.on('update-not-available', (info) => log('info', 'updater', 'this is the latest version', {version: info.version}));
    updater.on('download-progress', (p) => {
      if (downloading) say(`Downloading the update: ${Math.round(p.percent)} %.`);
    });
    updater.on('update-downloaded', (info) => {
      downloading = false;
      log('info', 'updater', 'update downloaded; it installs when the application quits', {version: info.version});
      say(`Ensemble ${info.version} is downloaded. It is installed when you quit.`);
    });
    updater.on('error', (e) => {
      log('warn', 'updater', 'update check or download failed; this version keeps running', {downloading}, e);
      if (downloading) say(`The update could not be downloaded: ${e.message}`, 'warn', {id: 'update:download', label: 'Try again'});
      downloading = false;
    });
    try {
      await updater.checkForUpdates();
    } catch (e) {
      // Offline, or the release list is unreachable: not something to show on Home.
      log('warn', 'updater', 'could not check for updates', {}, e);
    }
    return {checking: true};
  };

  const download = async () => {
    if (!updater || downloading) return {ok: false};
    downloading = true;
    say('Downloading the update…');
    try {
      await updater.downloadUpdate();
      return {ok: true};
    } catch (e) {
      log('warn', 'updater', 'update download failed', {}, e);
      downloading = false;
      say(`The update could not be downloaded: ${/** @type {Error} */ (e).message}`, 'warn', {id: 'update:download', label: 'Try again'});
      return {ok: false};
    }
  };

  return {start, download, unavailable};
};
