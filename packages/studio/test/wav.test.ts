// Reading stored audio: the header as encoders write it, the frames as numbers at any position,
// what is refused, how many files stay open, that a file replaced under an open reader is read
// anew, and the waveform coding.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {MAX_OPEN, PEAK_RATE, WavError, fileHash, forgetWav, forgetWavsUnder, openWavCount, peakByte, readFrames, readWavInfo, wavIdentity, wavPeaks} from '../server/audio/wav';
import {constant, ramp, wavBytes, writeWav, type Signal, type WavSpec} from './helpers/audio';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-wav-'));
after(() => {
  forgetWavsUnder(root);
  fs.rmSync(root, {recursive: true, force: true});
});

let n = 0;
const file = (spec: WavSpec, signal: Signal) => writeWav(path.join(root, `w${n++}.wav`), spec, signal);
/** A signal whose every frame and channel is told apart and is exact in 16 bits. */
const steps: Signal = (i, ch) => ((i + 1) * (ch === 0 ? 1 : -2)) / 32768;

test('the format and the place of the frames are read from the header', async () => {
  assert.deepEqual(await readWavInfo(file({frames: 100, channels: 1, encoding: 's16'}, steps)), {frames: 100, channels: 1, encoding: 's16', sampleRate: 48000, dataOffset: 44});
  assert.deepEqual(await readWavInfo(file({frames: 7, channels: 2, encoding: 's24'}, steps)), {frames: 7, channels: 2, encoding: 's24', sampleRate: 48000, dataOffset: 44});
  assert.deepEqual(await readWavInfo(file({frames: 9, channels: 2, encoding: 'f32'}, steps)), {frames: 9, channels: 2, encoding: 'f32', sampleRate: 48000, dataOffset: 44});
  // As encoders write 24 bit and float: the extensible format, and metadata before the data.
  assert.deepEqual(await readWavInfo(file({frames: 7, channels: 2, encoding: 's24', extensible: true}, steps)), {frames: 7, channels: 2, encoding: 's24', sampleRate: 48000, dataOffset: 68});
  assert.deepEqual(await readWavInfo(file({frames: 5, channels: 1, encoding: 'f32', extensible: true, list: true}, steps)), {frames: 5, channels: 1, encoding: 'f32', sampleRate: 48000, dataOffset: 68 + 8 + 18});
  assert.deepEqual(await readWavInfo(file({frames: 5, channels: 1, encoding: 's16', list: true}, steps)), {frames: 5, channels: 1, encoding: 's16', sampleRate: 48000, dataOffset: 44 + 8 + 18});
  // An empty file of the right kind is a file with no frames.
  assert.equal((await readWavInfo(file({frames: 0, channels: 2, encoding: 's16'}, steps))).frames, 0);
});

test('a data length the writer never filled in means: to the end of the file', async () => {
  for (const len of [0, 0xffffffff]) {
    const bytes = wavBytes({frames: 50, channels: 2, encoding: 's16'}, steps);
    bytes.writeUInt32LE(len, 40);
    const f = path.join(root, `open-ended-${len}.wav`);
    fs.writeFileSync(f, bytes);
    assert.equal((await readWavInfo(f)).frames, 50);
    assert.equal((await readFrames(f, 49, 5))[0], 50 / 32768);
  }
  // A header that promises more than the file holds: the frames that are there.
  const bytes = wavBytes({frames: 50, channels: 1, encoding: 's16'}, steps);
  const f = path.join(root, 'truncated.wav');
  fs.writeFileSync(f, bytes.subarray(0, 44 + 60));
  assert.equal((await readWavInfo(f)).frames, 30);
});

test('anything that is not stored audio is refused with what was found', async () => {
  const refused = async (f: string, found: RegExp) => {
    await assert.rejects(readWavInfo(f), (e: unknown) => e instanceof WavError && found.test(e.found) && e.file === f, f);
    await assert.rejects(readFrames(f, 0, 10), WavError);
  };
  await refused(file({frames: 10, channels: 2, encoding: 's16', rate: 44100}, steps), /44100 Hz/);
  await refused(file({frames: 10, channels: 3, encoding: 's16'}, steps), /3 channels/);
  await refused(file({frames: 10, channels: 6, encoding: 'f32', extensible: true}, steps), /6 channels/);
  await refused(file({frames: 10, channels: 1, encoding: 'u8'}, steps), /8 bit/);
  const text = path.join(root, 'notes.wav');
  fs.writeFileSync(text, 'not audio at all, just some text that is long enough to be read');
  await refused(text, /not a RIFF/);
  const tiny = path.join(root, 'tiny.wav');
  fs.writeFileSync(tiny, 'RIFF');
  await refused(tiny, /not a RIFF/);
  const headless = path.join(root, 'headless.wav');
  fs.writeFileSync(headless, wavBytes({frames: 4, channels: 1, encoding: 's16'}, steps).subarray(0, 36));
  await refused(headless, /no data chunk/);
  await assert.rejects(readWavInfo(path.join(root, 'absent.wav')), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
  // A refused file is not kept open.
  assert.equal(openWavCount() <= MAX_OPEN, true);
});

test('frames come back as the numbers that were written, from any position', async () => {
  for (const encoding of ['s16', 's24', 'f32'] as const) {
    for (const channels of [1, 2]) {
      for (const extensible of [false, true]) {
        const f = file({frames: 1000, channels, encoding, extensible, list: extensible}, steps);
        const all = await readFrames(f, 0, 1000);
        assert.equal(all.length, 1000 * channels);
        for (let i = 0; i < 1000; i += 37) for (let ch = 0; ch < channels; ch++) assert.equal(all[i * channels + ch], Math.fround(steps(i, ch)), `${encoding} ${channels}ch frame ${i}`);
        // From the middle.
        const mid = await readFrames(f, 400, 3);
        assert.deepEqual([...mid], Array.from({length: 3 * channels}, (_, k) => Math.fround(steps(400 + Math.floor(k / channels), k % channels))));
        // Across the end: only what is there. Past the end: nothing.
        assert.equal((await readFrames(f, 990, 50)).length, 10 * channels);
        assert.equal((await readFrames(f, 999, 1))[0], Math.fround(steps(999, 0)));
        assert.equal((await readFrames(f, 1000, 10)).length, 0);
        assert.equal((await readFrames(f, 5000, 10)).length, 0);
        assert.equal((await readFrames(f, 10, 0)).length, 0);
      }
    }
  }
});

test('the scale of each encoding: full scale negative is −1, floats pass as they are', async () => {
  const edge: Signal = (i) => [-1, 32767 / 32768, 0, 1 / 32768][i];
  assert.deepEqual([...(await readFrames(file({frames: 4, encoding: 's16'}, edge), 0, 4))], [-1, 32767 / 32768, 0, 1 / 32768]);
  const fine: Signal = (i) => [-1, 8388607 / 8388608, 1 / 8388608, -1 / 8388608][i];
  assert.deepEqual([...(await readFrames(file({frames: 4, encoding: 's24'}, fine), 0, 4))], [-1, 8388607 / 8388608, 1 / 8388608, -1 / 8388608]);
  // A float file may hold values over full scale; they are not clipped here.
  const hot: Signal = (i) => [1.5, -3, 1e-9, 0.1][i];
  assert.deepEqual([...(await readFrames(file({frames: 4, encoding: 'f32'}, hot), 0, 4))], [1.5, -3, Math.fround(1e-9), Math.fround(0.1)]);
  await assert.rejects(readFrames(file({frames: 4}, edge), -1, 2), RangeError);
  await assert.rejects(readFrames(file({frames: 4}, edge), 0.5, 2), RangeError);
});

test('at most 32 files stay open, whatever the number of files read', async () => {
  forgetWavsUnder(root);
  assert.equal(openWavCount(), 0);
  const files = Array.from({length: 80}, (_, i) => file({frames: 20, channels: 1}, constant((i + 1) / 256)));
  // Read one after the other.
  for (const [i, f] of files.entries()) {
    assert.equal((await readFrames(f, 3, 1))[0], (i + 1) / 256);
    assert.ok(openWavCount() <= MAX_OPEN, `${openWavCount()} files open after ${i + 1} reads`);
  }
  assert.equal(openWavCount(), MAX_OPEN);
  // Read all at once: every read gets its frames, and afterwards the bound holds again.
  const got = await Promise.all(files.map((f) => readFrames(f, 0, 20)));
  for (const [i, block] of got.entries()) assert.equal(block[19], (i + 1) / 256);
  assert.ok(openWavCount() <= MAX_OPEN);
  // A file that was closed is simply opened again.
  assert.equal((await readFrames(files[0], 0, 1))[0], 1 / 256);
  forgetWav(files[0]);
  forgetWav(files[0]);
  assert.equal((await readFrames(files[0], 0, 1))[0], 1 / 256);
});

test('a file replaced by another under the same path is read anew', async () => {
  const f = file({frames: 100, channels: 1}, constant(0.25));
  assert.equal((await readFrames(f, 0, 1))[0], 0.25);
  const first = await wavIdentity(f);
  // Renamed over, as the store replaces content: other length, other channel count.
  const next = path.join(root, 'next.tmp');
  writeWav(next, {frames: 300, channels: 2, encoding: 'f32'}, constant(0.5));
  fs.renameSync(next, f);
  assert.deepEqual(await readWavInfo(f), {frames: 300, channels: 2, encoding: 'f32', sampleRate: 48000, dataOffset: 44});
  assert.deepEqual([...(await readFrames(f, 299, 1))], [0.5, 0.5]);
  assert.notEqual(await wavIdentity(f), first);
  assert.equal(await wavIdentity(f), await wavIdentity(f));
  // Removed: the next read fails, and nothing of it stays open.
  const before = openWavCount();
  fs.rmSync(f);
  await assert.rejects(readFrames(f, 0, 1), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
  assert.equal(openWavCount(), before - 1);
  // Put back: read again.
  writeWav(f, {frames: 10, channels: 1}, constant(0.125));
  assert.equal((await readFrames(f, 9, 1))[0], 0.125);
});

test('everything open under a folder can be let go at once', async () => {
  const sub = path.join(root, 'project-a');
  const other = path.join(root, 'project-ab');
  const a = writeWav(path.join(sub, 'audio', 'a.wav'), {frames: 4}, constant(0.5));
  const b = writeWav(path.join(other, 'b.wav'), {frames: 4}, constant(0.5));
  forgetWavsUnder(root);
  await readFrames(a, 0, 1);
  await readFrames(b, 0, 1);
  assert.equal(openWavCount(), 2);
  forgetWavsUnder(sub);
  assert.equal(openWavCount(), 1);
  forgetWavsUnder(other);
  assert.equal(openWavCount(), 0);
});

test('the content of a file has a hash of 16 hex digits', async () => {
  const a = file({frames: 100}, constant(0.5));
  const b = file({frames: 100}, constant(0.5));
  const c = file({frames: 100}, constant(0.25));
  assert.match(await fileHash(a), /^[0-9a-f]{16}$/);
  assert.equal(await fileHash(a), await fileHash(b));
  assert.notEqual(await fileHash(a), await fileHash(c));
  await assert.rejects(fileHash(path.join(root, 'absent.bin')));
});

test('the waveform: one byte per hundredth of a second, half a decibel a step, 255 for silence', async () => {
  assert.equal(PEAK_RATE, 100);
  assert.deepEqual([peakByte(1), peakByte(2), peakByte(0.5), peakByte(0.1), peakByte(0.001), peakByte(0), peakByte(1e-9)], [0, 0, 12, 40, 120, 255, 255]);
  // 1.2 s: silence, then full scale, then −20 dB on the right side only, then a lone peak.
  const signal: Signal = (i, ch) => {
    if (i < 480 * 10) return 0;
    if (i < 480 * 20) return i % 2 ? 0.999 : -1;
    if (i < 480 * 100) return ch === 1 ? 0.1 : 0;
    return i === 480 * 110 + 7 ? 0.5 : 0;
  };
  for (const encoding of ['s16', 'f32'] as const) {
    const peaks = await wavPeaks(file({frames: 57600 + 100, channels: 2, encoding}, signal));
    // The last 100 frames make a last, shorter stretch.
    assert.equal(peaks.length, 121);
    assert.deepEqual([...peaks.subarray(0, 10)], Array(10).fill(255));
    assert.deepEqual([...peaks.subarray(10, 20)], Array(10).fill(0));
    assert.deepEqual([...peaks.subarray(20, 100)], Array(80).fill(40));
    assert.deepEqual([...peaks.subarray(100, 121)], Array.from({length: 21}, (_, k) => (k === 10 ? 12 : 255)));
  }
  assert.equal((await wavPeaks(file({frames: 0}, ramp(0.001)))).length, 0);
  assert.equal((await wavPeaks(file({frames: 1}, constant(1 / 32768)))).length, 1);
});
