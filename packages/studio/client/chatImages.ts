// Images waiting in a chat input (the composer, a comment card) until their message is sent:
// which files of a paste or a drop are taken, which are refused and why, and the preview URLs
// that have to be given back.
import {CHAT_IMAGE_FORMATS_TEXT, CHAT_IMAGE_MIMES, MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES} from '../shared/chatImages';
import {clog} from './log';

/** One image in a chat input. `url` is an object URL of `file`, for the preview. */
export type PendingImage = {id: string; file: File; url: string};

const isImage = (f: File) => f.type.startsWith('image/');

/** The images a paste carries, or none when the paste is text. */
export const imagesOfPaste = (data: DataTransfer | null): File[] => {
  if (!data) return [];
  const files = Array.from(data.files).filter(isImage);
  if (!files.length) return [];
  // A spreadsheet or a document offers a picture of the copied cells beside their text; there the
  // text is what was copied. A screenshot, a copied picture or a copied file has no such text.
  const types = Array.from(data.types);
  if (types.includes('text/plain') && types.includes('text/html') && data.getData('text/plain').trim()) return [];
  return files;
};

/** Whether a drag carries files at all (their kinds are only known when they are dropped). */
export const dragHasFiles = (data: DataTransfer | null): boolean => !!data && Array.from(data.types).includes('Files');

/** The images among dropped files, and how many of the files were something else. */
export const imagesOfDrop = (data: DataTransfer | null): {files: File[]; others: number} => {
  const all = data ? Array.from(data.files) : [];
  const files = all.filter(isImage);
  return {files, others: all.length - files.length};
};

const nameOf = (f: File) => (f.name && f.name !== 'image.png' ? `“${f.name}”` : 'The image');

/**
 * Takes `files` into an input that already holds `have` images. What cannot be attached (another
 * format, too large, one too many) is left out and said in `refused`, one sentence per reason.
 */
export const admitImages = (files: File[], have: number): {images: PendingImage[]; refused: string[]} => {
  const images: PendingImage[] = [];
  const refused: string[] = [];
  let over = 0;
  for (const file of files) {
    if (!CHAT_IMAGE_MIMES.includes(file.type)) refused.push(`${nameOf(file)} is not a ${CHAT_IMAGE_FORMATS_TEXT} image.`);
    else if (file.size > MAX_CHAT_IMAGE_BYTES) refused.push(`${nameOf(file)} is larger than ${Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))} MB.`);
    else if (file.size === 0) refused.push(`${nameOf(file)} is empty.`);
    else if (have + images.length >= MAX_CHAT_IMAGES) over++;
    else images.push({id: crypto.randomUUID(), file, url: URL.createObjectURL(file)});
  }
  if (over) refused.push(`A message carries at most ${MAX_CHAT_IMAGES} images; ${over === 1 ? 'one was' : `${over} were`} left out.`);
  if (refused.length) clog('warn', 'chat.images', 'some images were not attached', {given: files.length, attached: images.length, refused});
  else if (images.length) clog('debug', 'chat.images', 'images attached', {count: images.length, bytes: images.reduce((n, i) => n + i.file.size, 0)});
  return {images, refused};
};

/** Gives back the preview URLs of images that left their input (sent or removed). */
export const releaseImages = (images: readonly PendingImage[]): void => {
  for (const i of images) URL.revokeObjectURL(i.url);
};
