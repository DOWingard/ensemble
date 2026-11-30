import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wavHeader24, encodePcm24Parts, encodeWav24, WAV_HEADER_BYTES, PCM24_MAX } from '../public/js/wav.js';
import { checkImportHeader } from '../server/wav.js';

const s24 = (b, i) => ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) << 8) >> 8;
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

test('the header is the canonical 44 bytes of 24-bit PCM', () => {
  const h = wavHeader24(1000, 2, 48000);
  assert.equal(h.length, WAV_HEADER_BYTES);
  const b = Buffer.from(h);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), 36 + 6000);
  assert.equal(b.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.deepEqual([b.readUInt32LE(16), b.readUInt16LE(20), b.readUInt16LE(22), b.readUInt32LE(24), b.readUInt32LE(28), b.readUInt16LE(32), b.readUInt16LE(34)], [16, 1, 2, 48000, 288000, 6, 24]);
  assert.equal(b.toString('ascii', 36, 40), 'data');
  assert.equal(b.readUInt32LE(40), 6000);
  assert.throws(() => wavHeader24(-1, 1, 48000), RangeError);
  assert.throws(() => wavHeader24(10, 0, 48000), RangeError);
  assert.throws(() => wavHeader24(2 ** 31, 2, 48000), RangeError, 'over 4 GB');
});

test('samples are rounded to 24 bits, interleaved, and clipping is counted', () => {
  const L = Float32Array.from([0, 0.5, -0.5, 1, -1, 1.5, -2, Number.NaN]);
  const R = Float32Array.from([0.25, 0, 0, 0, 0, 0, 0, 0]);
  const { parts, clipped, frames } = encodePcm24Parts([L, R]);
  assert.equal(frames, 8);
  assert.equal(clipped, 2);
  const b = concat(parts);
  assert.equal(b.length, 8 * 2 * 3);
  const got = [];
  for (let i = 0; i < b.length; i += 3) got.push(s24(b, i));
  assert.deepEqual(got.filter((_, i) => i % 2 === 0), [0, Math.round(0.5 * PCM24_MAX), Math.round(-0.5 * PCM24_MAX), PCM24_MAX, -PCM24_MAX, PCM24_MAX, -PCM24_MAX, 0]);
  assert.equal(got[1], Math.round(0.25 * PCM24_MAX));
});

test('parts split on frame boundaries and join to the same bytes', () => {
  const n = 1001;
  const L = Float32Array.from({ length: n }, (_, i) => Math.sin(i / 7) * 0.8);
  const one = encodePcm24Parts([L], { chunkFrames: n });
  const many = encodePcm24Parts([L], { chunkFrames: 100 });
  assert.equal(one.parts.length, 1);
  assert.equal(many.parts.length, 11);
  assert.ok(many.parts.slice(0, -1).every((p) => p.length === 300));
  assert.equal(many.parts.at(-1).length, 3);
  assert.deepEqual(concat(many.parts), concat(one.parts));
  assert.deepEqual(encodePcm24Parts([new Float32Array(0)]).parts, []);
  assert.throws(() => encodePcm24Parts([new Float32Array(2), new Float32Array(3)]), RangeError);
});

test('scale multiplies before encoding (an import lowered to avoid clipping)', () => {
  const L = Float32Array.from([2, -1.6]);
  const { parts, clipped } = encodePcm24Parts([L], { scale: 0.5 });
  assert.equal(clipped, 0);
  const b = concat(parts);
  assert.deepEqual([s24(b, 0), s24(b, 3)], [PCM24_MAX, Math.round(-0.8 * PCM24_MAX)]);
});

test('a whole file passes the server import check', () => {
  const L = new Float32Array(480);
  const { parts } = encodeWav24([L, L], 48000);
  const file = Buffer.from(concat(parts));
  assert.deepEqual(checkImportHeader(file), { channels: 2, rate: 48000, bits: 24, dataBytes: 480 * 6 });
});
