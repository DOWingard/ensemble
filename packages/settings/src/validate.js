// One folder check for the main process and both servers: a folder the user typed or chose is
// accepted only when it is real, exists, is a directory, can be written to, and lies outside the
// places agents and the application write into.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {expandHome} from './paths.js';

/** True when `child` is `parent` or inside it (both already resolved). */
export const isInside = (/** @type {string} */ parent, /** @type {string} */ child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};

/** realpath of the deepest existing ancestor joined with the rest, so a folder that does not exist yet still compares. */
const realish = async (/** @type {string} */ p) => {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(cur), ...rest.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
};

/**
 * Checks, in order (the first failure is the stated reason):
 *   1. after expanding a leading `~`, the path is absolute;
 *   2. it exists (symlinks are followed);
 *   3. it is a directory;
 *   4. it is writable, proved by creating and deleting a probe file (permission bits alone are
 *      wrong on network and FUSE mounts);
 *   5. its real path is outside every `forbidden` folder.
 * Never creates the folder.
 *
 * @param {unknown} input
 * @param {{forbidden?: {path: string, what: string}[], probe?: boolean}} [opts] probe: false skips step 4 (launch check)
 * @returns {Promise<{ok: true, path: string} | {ok: false, code: 'empty' | 'not-absolute' | 'missing' | 'not-a-directory' | 'not-writable' | 'forbidden' | 'unreadable', reason: string}>}
 */
export const validateDir = async (input, opts = {}) => {
  if (typeof input !== 'string' || !input.trim()) return {ok: false, code: 'empty', reason: 'no folder was given'};
  const expanded = expandHome(input.trim());
  if (!path.isAbsolute(expanded)) return {ok: false, code: 'not-absolute', reason: `"${input}" is not an absolute path (start it with / or ~/)`};
  let real;
  try {
    real = await fs.realpath(expanded);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {ok: false, code: 'missing', reason: `${expanded} does not exist`};
    return {ok: false, code: 'unreadable', reason: `${expanded} cannot be reached (${code ?? /** @type {Error} */ (e).message})`};
  }
  let st;
  try {
    st = await fs.stat(real);
  } catch (e) {
    return {ok: false, code: 'unreadable', reason: `${real} cannot be read (${/** @type {NodeJS.ErrnoException} */ (e).code ?? /** @type {Error} */ (e).message})`};
  }
  if (!st.isDirectory()) return {ok: false, code: 'not-a-directory', reason: `${real} is a file, not a folder`};
  if (opts.probe !== false) {
    const probe = path.join(real, `.ensemble-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fs.writeFile(probe, '', {flag: 'wx'});
      await fs.unlink(probe);
    } catch (e) {
      // A probe that was created but could not be deleted must not be left behind silently.
      await fs.unlink(probe).catch(() => {});
      return {ok: false, code: 'not-writable', reason: `${real} cannot be written to (${/** @type {NodeJS.ErrnoException} */ (e).code ?? /** @type {Error} */ (e).message})`};
    }
  }
  for (const f of opts.forbidden ?? []) {
    if (isInside(await realish(f.path), real)) return {ok: false, code: 'forbidden', reason: `${real} is inside ${f.what} (${f.path}); choose a folder outside it`};
  }
  return {ok: true, path: real};
};
