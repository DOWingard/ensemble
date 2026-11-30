// Images attached to chat messages: the limits the page and the server agree on, and what the
// chat input takes from a paste or a drop. Nothing here touches the page, so the server and the
// tests import it too.

/** Images one message may carry. */
export const MAX_IMAGES = 8;
/** Largest image file accepted. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const IMAGE_FORMATS_TEXT = 'PNG, JPEG, GIF or WebP';

const isImage = (f) => typeof f.type === 'string' && f.type.startsWith('image/');

/** The images a paste carries, or none when the paste is text. */
export function imagesOfPaste(data) {
  if (!data) return [];
  const files = Array.from(data.files).filter(isImage);
  if (!files.length) return [];
  // A spreadsheet or a document offers a picture of the copied cells beside their text; there the
  // text is what was copied. A screenshot, a copied picture or a copied file has no such text.
  const types = Array.from(data.types);
  if (types.includes('text/plain') && types.includes('text/html') && data.getData('text/plain').trim()) return [];
  return files;
}

/** Whether a drag carries files at all (their kinds are only known when they are dropped). */
export const dragHasFiles = (data) => Boolean(data) && Array.from(data.types).includes('Files');

/** The images among dropped files, and how many of the files were something else. */
export function imagesOfDrop(data) {
  const all = data ? Array.from(data.files) : [];
  const files = all.filter(isImage);
  return { files, others: all.length - files.length };
}

const nameOf = (f) => (f.name && f.name !== 'image.png' ? `“${f.name}”` : 'The image');

/**
 * Takes `files` into an input that already holds `have` images. What cannot be attached (another
 * format, too large, one too many) is left out and said in `refused`, one sentence per reason.
 * @returns {{images: {id: string, file: File, url: string}[], refused: string[]}} `url` previews the file
 */
export function admitImages(files, have) {
  const images = [];
  const refused = [];
  let over = 0;
  for (const file of files) {
    if (!IMAGE_MIMES.includes(file.type)) refused.push(`${nameOf(file)} is not a ${IMAGE_FORMATS_TEXT} image.`);
    else if (file.size > MAX_IMAGE_BYTES) refused.push(`${nameOf(file)} is larger than ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`);
    else if (file.size === 0) refused.push(`${nameOf(file)} is empty.`);
    else if (have + images.length >= MAX_IMAGES) over++;
    else images.push({ id: crypto.randomUUID(), file, url: URL.createObjectURL(file) });
  }
  if (over) refused.push(`A message carries at most ${MAX_IMAGES} images; ${over === 1 ? 'one was' : `${over} were`} left out.`);
  return { images, refused };
}

/** Gives back the preview URLs of images that left the input (sent or removed). */
export function releaseImages(images) {
  for (const i of images) URL.revokeObjectURL(i.url);
}
