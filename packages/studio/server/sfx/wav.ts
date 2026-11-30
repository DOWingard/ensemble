// WAV files of rendered sounds in transit: the file a render is written to before the audio store
// imports it (32-bit float, which the store keeps as it is), and the files engines that render to
// disk produce (Csound, Pure Data), decoded whatever their sample format.
import fs from 'node:fs/promises';
import {SFX_SAMPLE_RATE} from '../../shared/sound';

export class SfxWavError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SfxWavError';
  }
}

/** A 32-bit float WAV (format 3) of interleaved samples. */
export const encodeWavF32 = (pcm: Float32Array, channels: 1 | 2, sampleRate = SFX_SAMPLE_RATE): Buffer => {
  const frames = Math.floor(pcm.length / channels);
  const dataBytes = frames * channels * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 4, 28);
  buf.writeUInt16LE(channels * 4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames * channels; i++) buf.writeFloatLE(Number.isFinite(pcm[i]) ? pcm[i] : 0, 44 + 4 * i);
  return buf;
};

/** Writes the float WAV of `pcm` to `file` (private to the user). */
export const writeWavF32 = async (file: string, pcm: Float32Array, channels: 1 | 2): Promise<void> => {
  await fs.writeFile(file, encodeWavF32(pcm, channels), {mode: 0o600});
};

export type DecodedWav = {pcm: Float32Array; frames: number; channels: 1 | 2; sampleRate: number; format: string};

/** Decodes a WAV of 1 or 2 channels: 16, 24 or 32-bit integers, or 32 or 64-bit floats (plain or
 * WAVE_FORMAT_EXTENSIBLE). A data chunk longer than the file (an engine killed while writing) is
 * read as far as it goes. */
export const decodeWav = (buf: Buffer): DecodedWav => {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new SfxWavError('not a RIFF/WAVE file');
  let fmt: {tag: number; channels: number; rate: number; bits: number} | null = null;
  let data: Buffer | null = null;
  for (let pos = 12; pos + 8 <= buf.length; ) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = buf.subarray(pos + 8, Math.min(buf.length, pos + 8 + size));
    if (id === 'fmt ') {
      if (body.length < 16) throw new SfxWavError('the format chunk is too short');
      let tag = body.readUInt16LE(0);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (tag === 0xfffe && body.length >= 26) tag = body.readUInt16LE(24);
      fmt = {tag, channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14)};
    } else if (id === 'data') {
      data = body;
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (!fmt) throw new SfxWavError('no format chunk');
  if (!data) throw new SfxWavError('no data chunk');
  if (fmt.channels !== 1 && fmt.channels !== 2) throw new SfxWavError(`${fmt.channels} channels; only 1 or 2 are accepted`);
  const width = fmt.bits / 8;
  const kind = fmt.tag === 1 ? `s${fmt.bits}` : fmt.tag === 3 ? `f${fmt.bits}` : `format ${fmt.tag}`;
  const readers: Record<string, (i: number) => number> = {
    s16: (i) => data!.readInt16LE(i * 2) / 32768,
    s24: (i) => data!.readIntLE(i * 3, 3) / 8388608,
    s32: (i) => data!.readInt32LE(i * 4) / 2147483648,
    f32: (i) => data!.readFloatLE(i * 4),
    f64: (i) => data!.readDoubleLE(i * 8),
  };
  const read = readers[kind];
  if (!read) throw new SfxWavError(`unsupported sample format (${kind})`);
  const channels = fmt.channels as 1 | 2;
  const frames = Math.floor(data.length / (width * channels));
  const pcm = new Float32Array(frames * channels);
  for (let i = 0; i < pcm.length; i++) pcm[i] = read(i);
  return {pcm, frames, channels, sampleRate: fmt.rate, format: kind};
};
