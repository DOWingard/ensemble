// Minimal RIFF/WAVE helpers: header construction, header parsing, and repair of
// files left with zero/stale size fields (e.g. after a crash mid-recording).
import fs from 'node:fs';
import { logger } from './log.js';

const log = logger('wav');

export function wavHeader({ rate, channels, bits, dataBytes = 0 }) {
  const h = Buffer.alloc(44);
  const blockAlign = channels * (bits / 8);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * blockAlign, 28);
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** Rewrite the size fields of a canonical 44-byte-header WAV opened as fd. */
export function patchSizes(fd, dataBytes) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(36 + dataBytes, 0);
  fs.writeSync(fd, b, 0, 4, 4);
  b.writeUInt32LE(dataBytes, 0);
  fs.writeSync(fd, b, 0, 4, 40);
}

/**
 * Parse chunk headers of a WAV file. Returns format info and data chunk location,
 * or null if the file is not a readable PCM/float WAV.
 */
export function readWavInfo(path) {
  let fd;
  try {
    fd = fs.openSync(path, 'r');
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let pos = 12;
    let fmt = null;
    while (pos + 8 <= head.length) {
      const id = head.toString('ascii', pos, pos + 4);
      const len = head.readUInt32LE(pos + 4);
      if (id === 'fmt ') {
        fmt = {
          format: head.readUInt16LE(pos + 8),
          channels: head.readUInt16LE(pos + 10),
          rate: head.readUInt32LE(pos + 12),
          bits: head.readUInt16LE(pos + 22),
        };
      } else if (id === 'data') {
        if (!fmt) return null;
        const dataStart = pos + 8;
        const available = size - dataStart;
        // A zero or oversized length means the writer never finalized the header.
        const dataBytes = len === 0 || len > available ? available : len;
        const frameBytes = fmt.channels * (fmt.bits / 8);
        return {
          ...fmt,
          dataStart,
          dataBytes,
          declaredBytes: len,
          fileSize: size,
          duration: frameBytes ? dataBytes / frameBytes / fmt.rate : 0,
        };
      }
      pos += 8 + len + (len % 2);
    }
    return null;
  } catch (err) {
    log.warn('failed to read wav header', { path, err });
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Every sample the project stores is this: 48 kHz, 24-bit PCM, mono or stereo. */
export const SAMPLE_RATE = 48000;
export const SAMPLE_BITS = 24;

/**
 * The format of an uploaded sample from its first 44 bytes, or null unless they are the canonical
 * header of 48 kHz 24-bit PCM with one or two channels (what the page's encoder writes).
 * @param {Buffer} buf at least 44 bytes
 * @returns {{channels: number, rate: number, bits: number, dataBytes: number} | null}
 */
export function checkImportHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 16) !== 'WAVEfmt ' || buf.toString('ascii', 36, 40) !== 'data') return null;
  const fmtLen = buf.readUInt32LE(16);
  const format = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const rate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28);
  const blockAlign = buf.readUInt16LE(32);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  if (fmtLen !== 16 || format !== 1 || bits !== SAMPLE_BITS || rate !== SAMPLE_RATE) return null;
  if (channels !== 1 && channels !== 2) return null;
  if (blockAlign !== channels * 3 || byteRate !== rate * blockAlign) return null;
  if (buf.readUInt32LE(4) !== 36 + dataBytes || dataBytes % blockAlign !== 0) return null;
  return { channels, rate, bits, dataBytes };
}

/** Fix the size fields of a canonical WAV whose declared data length disagrees with the file. */
export function repairIfNeeded(path) {
  const info = readWavInfo(path);
  if (!info || info.dataStart !== 44) return false;
  const frameBytes = info.channels * (info.bits / 8);
  const actual = info.fileSize - 44 - ((info.fileSize - 44) % frameBytes);
  if (info.declaredBytes === actual) return false;
  const fd = fs.openSync(path, 'r+');
  try {
    patchSizes(fd, actual);
  } finally {
    fs.closeSync(fd);
  }
  log.warn('repaired unfinalized wav header', { path, declared: info.declaredBytes, actual });
  return true;
}
