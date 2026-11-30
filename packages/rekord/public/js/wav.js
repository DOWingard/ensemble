// 24-bit PCM WAV encoding in parts (pure, DOM-free). Exports and imports both store 48 kHz 24-bit
// little-endian PCM behind the canonical 44-byte header. The data is produced in parts of
// `chunkFrames` frames, so a long render becomes a Blob of parts instead of one more copy of
// the whole file in memory.

export const WAV_HEADER_BYTES = 44;
export const PCM24_MAX = 8388607;
/** Ten seconds at 48 kHz. */
export const DEFAULT_CHUNK_FRAMES = 480000;

/** The canonical header of a 24-bit PCM file with `frames` frames. */
export function wavHeader24(frames, channels, rate) {
  if (!Number.isInteger(frames) || frames < 0) throw new RangeError(`frames must be a whole number >= 0, got ${frames}`);
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) throw new RangeError(`channels must be 1-8, got ${channels}`);
  if (!Number.isInteger(rate) || rate <= 0) throw new RangeError(`rate must be a positive whole number, got ${rate}`);
  const blockAlign = channels * 3;
  const dataBytes = frames * blockAlign;
  if (36 + dataBytes > 0xffffffff) throw new RangeError('the audio is too long for one WAV file');
  const h = new Uint8Array(WAV_HEADER_BYTES);
  const v = new DataView(h.buffer);
  const str = (o, s) => {
    for (let i = 0; i < s.length; i++) h[o + i] = s.charCodeAt(i);
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 24, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  return h;
}

/**
 * Interleave and encode float channels (each in [-1, 1]) as 24-bit PCM. Every sample is multiplied
 * by `scale` first; a result beyond full scale is clipped and counted.
 * @param {Float32Array[]} channels equal lengths
 * @param {{ scale?: number, chunkFrames?: number }} [o]
 * @returns {{ parts: Uint8Array[], clipped: number, frames: number }}
 */
export function encodePcm24Parts(channels, { scale = 1, chunkFrames = DEFAULT_CHUNK_FRAMES } = {}) {
  if (!Array.isArray(channels) || !channels.length) throw new TypeError('at least one channel is needed');
  const frames = channels[0].length;
  if (channels.some((c) => c.length !== frames)) throw new RangeError('all channels must have the same length');
  if (!Number.isFinite(scale)) throw new RangeError(`scale must be finite, got ${scale}`);
  const step = Math.max(1, Math.floor(chunkFrames));
  const ch = channels.length;
  const parts = [];
  let clipped = 0;
  for (let start = 0; start < frames; start += step) {
    const n = Math.min(step, frames - start);
    const out = new Uint8Array(n * ch * 3);
    let p = 0;
    for (let i = start; i < start + n; i++) {
      for (let c = 0; c < ch; c++) {
        let s = channels[c][i] * scale;
        if (s > 1 || s < -1) {
          clipped++;
          s = s > 1 ? 1 : -1;
        } else if (s !== s) s = 0; // NaN would otherwise encode as full scale noise
        const x = Math.round(s * PCM24_MAX);
        out[p++] = x & 0xff;
        out[p++] = (x >> 8) & 0xff;
        out[p++] = (x >> 16) & 0xff;
      }
    }
    parts.push(out);
  }
  return { parts, clipped, frames };
}

/** Header and data parts of a whole file, ready for `new Blob(parts, {type: 'audio/wav'})`. */
export function encodeWav24(channels, rate, opts) {
  const { parts, clipped, frames } = encodePcm24Parts(channels, opts);
  return { parts: [wavHeader24(frames, channels.length, rate), ...parts], clipped, frames };
}
