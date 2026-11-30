// Images attached to chat messages (pasted or dropped into the chat). They are kept beside the
// chats, in one folder for all scripts, each under a name of its own:
//
//   .scribe/chat-images/<uuid>.<ext>
//
// A message names its images; a chat that is renamed, copied by Save As or moved with its script
// therefore keeps them without any file being touched. The agent reads them from this folder,
// which it may read and not change. An image no chat names any more is removed by `prune`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './log.js';
import { IMAGE_FORMATS_TEXT, MAX_IMAGES, MAX_IMAGE_BYTES } from '../public/js/images.js';

export { MAX_IMAGES, MAX_IMAGE_BYTES };
const log = logger('images');
export const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
/** An image uploaded for a message that has not been sent yet is not an orphan. */
const PRUNE_GRACE_MS = 60 * 60_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
const startsWith = (data, bytes, at = 0) => data.length >= at + bytes.length && bytes.every((b, i) => data[at + i] === b);

/** The extension of an image by its first bytes; null when it is none of the accepted formats. */
export function sniffImage(data) {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'jpg';
  // "GIF87a" / "GIF89a"
  if (startsWith(data, [0x47, 0x49, 0x46, 0x38]) && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return 'gif';
  // "RIFF" <size> "WEBP"
  if (startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8)) return 'webp';
  return null;
}

export class ChatImages {
  /** @param {string} dir the folder the images are kept in (made when the first one is stored) */
  constructor(dir) {
    this.dir = path.resolve(dir);
  }

  exists() {
    return fs.existsSync(this.dir);
  }

  /** Stores one image and returns the name a message refers to it by. Refuses (400, 413) what is not an image of an accepted format or is too large. */
  save(data) {
    if (!Buffer.isBuffer(data) || !data.length) throw httpError(400, 'The image is empty');
    if (data.length > MAX_IMAGE_BYTES) throw httpError(413, `The image is larger than ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB`);
    const ext = sniffImage(data);
    if (!ext) {
      log.warn('upload refused: not an image of an accepted format', { bytes: data.length, head: data.subarray(0, 12).toString('hex') });
      throw httpError(400, `Only ${IMAGE_FORMATS_TEXT} images can be attached`);
    }
    const name = `${crypto.randomUUID()}.${ext}`;
    const file = path.join(this.dir, name);
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file); // a reader never sees half an image
    } catch (err) {
      log.error('could not store an attached image', { err, file });
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    log.info('attached image stored', { name, bytes: data.length });
    return name;
  }

  /** The file of a stored image; null for a name that is not one or has no file. */
  file(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
    const full = path.join(this.dir, name);
    try {
      return fs.statSync(full).isFile() ? full : null;
    } catch (err) {
      if (err.code !== 'ENOENT') log.error('could not look at an attached image', { err, name });
      return null;
    }
  }

  /** The images a message names, checked: each one stored here. Throws (400) for anything else, so a message can never point the agent at another file. */
  check(given) {
    if (given === undefined || given === null) return [];
    if (!Array.isArray(given)) throw httpError(400, 'images must be a list of attached images');
    if (given.length > MAX_IMAGES) throw httpError(400, `A message carries at most ${MAX_IMAGES} images`);
    const names = [];
    for (const name of given) {
      if (!this.file(name)) throw httpError(400, 'An attached image was not uploaded; attach it again');
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  /**
   * Removes the images no chat names. `referenced` holds every name still in use; a file newer
   * than the grace period is left, as its message may not have been sent yet.
   * @param {Set<string>} referenced
   */
  prune(referenced, graceMs = PRUNE_GRACE_MS) {
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch (err) {
      if (err.code !== 'ENOENT') log.error('could not list the attached images; none are removed', { err, dir: this.dir });
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (referenced.has(name)) continue;
      const full = path.join(this.dir, name);
      try {
        if (Date.now() - fs.statSync(full).mtimeMs < graceMs) continue;
        fs.rmSync(full, { force: true });
        removed++;
      } catch (err) {
        log.warn('could not remove an attached image no chat names', { err, name });
      }
    }
    if (removed) log.info('attached images no chat names were removed', { removed, kept: names.length - removed });
    return removed;
  }
}
