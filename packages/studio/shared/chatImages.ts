// Images attached to a chat message: the limits and the file naming the composer and the server
// agree on.

/** Project-relative folder the attached images of a project's chats are stored in. */
export const CHAT_IMAGE_DIR = '.studio/attachments';
/** Images one message may carry. */
export const MAX_CHAT_IMAGES = 8;
/** Largest image file accepted. */
export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;

/** The formats the agent can look at, by the first bytes of the file. */
export type ChatImageFormat = {ext: 'png' | 'jpg' | 'gif' | 'webp'; mime: string};
export const CHAT_IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const CHAT_IMAGE_FORMATS_TEXT = 'PNG, JPEG, GIF or WebP';

/** `.studio/attachments/<uuid>.<ext>`: the only paths a message may name as its images. */
export const CHAT_IMAGE_PATH_RE = /^\.studio\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;

const startsWith = (data: Uint8Array, bytes: number[], at = 0) => data.length >= at + bytes.length && bytes.every((b, i) => data[at + i] === b);

/** The image format of a file by its signature; null when it is none of the accepted ones. What
 * the sender calls the file is not looked at. */
export const sniffChatImage = (data: Uint8Array): ChatImageFormat | null => {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return {ext: 'png', mime: 'image/png'};
  if (startsWith(data, [0xff, 0xd8, 0xff])) return {ext: 'jpg', mime: 'image/jpeg'};
  // "GIF87a" / "GIF89a"
  if (startsWith(data, [0x47, 0x49, 0x46, 0x38]) && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return {ext: 'gif', mime: 'image/gif'};
  // "RIFF" <size> "WEBP"
  if (startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8)) return {ext: 'webp', mime: 'image/webp'};
  return null;
};
