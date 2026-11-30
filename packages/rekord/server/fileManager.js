// The name of the desktop's default file manager, for the "Show in …" menu label.
import { execFileSync } from 'node:child_process';
import { logger } from './log.js';

const log = logger('file-manager');
const KNOWN = { dolphin: 'Dolphin', nautilus: 'Files', nemo: 'Nemo', thunar: 'Thunar', caja: 'Caja', pcmanfm: 'PCManFM' };

/** e.g. "Dolphin"; "file manager" when the default folder handler is unknown or xdg-mime is missing. */
export function fileManagerName() {
  try {
    const id = execFileSync('xdg-mime', ['query', 'default', 'inode/directory'], { encoding: 'utf8', timeout: 2000 }).trim().toLowerCase();
    const hit = Object.keys(KNOWN).find((k) => id.includes(k));
    if (hit) return KNOWN[hit];
    log.debug('default folder handler not recognised; using a generic label', { id });
  } catch (err) {
    log.warn('could not query the default file manager; using a generic label', { err });
  }
  return 'file manager';
}
