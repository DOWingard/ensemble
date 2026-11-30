// Images the user attaches to a chat message (pasted or dropped into a chat input). Each is kept
// in the project as `.studio/attachments/<uuid>.<ext>`: the message names that path, the chat
// shows the file, and the agent looks at it with its Read tool, as it does a frame capture.
//
// The composer uploads an image when its message is sent, so a file here that no message names is
// one whose message never arrived. Such files are small in number and are left alone.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {CHAT_IMAGE_DIR, CHAT_IMAGE_FORMATS_TEXT, CHAT_IMAGE_PATH_RE, MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES, sniffChatImage} from '../../shared/chatImages';
import {log} from '../log';
import {badRequest} from '../projects/errors';

const mb = (bytes: number) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;

/** Stores one image in the project at `dir` and returns its project-relative path. Refuses (400)
 * what is not an image of an accepted format or is too large. */
export const saveChatImage = async (dir: string, data: Buffer, context: Record<string, unknown> = {}): Promise<{path: string; bytes: number}> => {
  const t0 = performance.now();
  if (!data.length) throw badRequest('the image is empty');
  if (data.length > MAX_CHAT_IMAGE_BYTES) throw badRequest(`the image is ${mb(data.length)}; the largest that can be attached is ${mb(MAX_CHAT_IMAGE_BYTES)}`);
  const format = sniffChatImage(data);
  if (!format) {
    log('warn', 'chat.images', 'upload refused: not an image of an accepted format', {...context, bytes: data.length, head: data.subarray(0, 12).toString('hex')});
    throw badRequest(`only ${CHAT_IMAGE_FORMATS_TEXT} images can be attached`);
  }
  const rel = `${CHAT_IMAGE_DIR}/${randomUUID()}.${format.ext}`;
  const file = path.join(dir, rel);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await fs.promises.mkdir(path.dirname(file), {recursive: true});
    await fs.promises.writeFile(tmp, data);
    // A reader never sees half an image.
    await fs.promises.rename(tmp, file);
  } catch (e) {
    log('error', 'chat.images', 'could not store an attached image', {...context, file: rel, bytes: data.length}, e);
    await fs.promises.rm(tmp, {force: true}).catch((err) => log('warn', 'chat.images', 'could not remove a partly written image', {...context, tmp}, err));
    throw e;
  }
  log('info', 'chat.images', 'attached image stored', {...context, file: rel, format: format.ext, bytes: data.length, ms: Math.round(performance.now() - t0)});
  return {path: rel, bytes: data.length};
};

/** The images a message names, checked: each a stored image of the project at `dir`. Throws (400)
 * for anything else, so a message can never point the agent at another file. */
export const checkChatImages = (dir: string, given: unknown): string[] => {
  if (given === undefined) return [];
  if (!Array.isArray(given)) throw badRequest('images must be a list of attached image paths');
  if (given.length > MAX_CHAT_IMAGES) throw badRequest(`a message carries at most ${MAX_CHAT_IMAGES} images`);
  const out: string[] = [];
  for (const [i, rel] of given.entries()) {
    if (typeof rel !== 'string' || !CHAT_IMAGE_PATH_RE.test(rel)) throw badRequest(`images[${i}] is not an attached image`);
    let isFile = false;
    try {
      isFile = fs.statSync(path.join(dir, rel)).isFile();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('error', 'chat.images', 'could not look at an attached image', {file: rel}, e);
    }
    if (!isFile) throw badRequest(`images[${i}] was not uploaded; attach the image again`);
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
};

/** What the agent is told about the images of a message: where each one is, and to look first. */
export const formatChatImages = (images: string[]): string => {
  const n = images.length;
  return [
    '<attached-images>',
    `The user attached ${n === 1 ? 'an image' : `${n} images`} to this message. Read ${n === 1 ? 'it' : 'each one'} with the Read tool before anything else: ${n === 1 ? 'it is' : 'they are'} part of what the user is telling you.`,
    ...images.map((rel, i) => `${i + 1}. ${rel}`),
    '</attached-images>',
  ].join('\n');
};
