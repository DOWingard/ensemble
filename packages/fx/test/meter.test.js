// The strip meter processor (fx-meter) under a fake AudioWorklet scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installWorkletEnv, registered, setFrame, QUANTUM } from './helpers/worklet-env.js';
import { tone, bursts } from './helpers/signals.js';

const SR = 48000;
installWorkletEnv(SR);
await import('../src/meter.processor.js');
const { LoudnessMeter } = await import('../src/loudness.js');

const make = (opts) => new (registered.get('fx-meter'))({ processorOptions: opts });

/** Drive the meter quantum by quantum; returns what it posted and the output blocks' largest |sample|. */
function run(proc, l, r = l, { connected = () => true, startFrame = 0 } = {}) {
  let outMax = 0;
  const before = proc.port.sent.length;
  for (let q = 0, s = 0; s < l.length; q++, s += QUANTUM) {
    setFrame(startFrame + s);
    const out = [[new Float32Array(QUANTUM).fill(7), new Float32Array(QUANTUM).fill(7)]];
    const input = connected(q) ? [l.subarray(s, s + QUANTUM), r.subarray(s, s + QUANTUM)] : [];
    assert.equal(proc.process([input], out), true);
    for (const ch of out[0]) for (const v of ch) outMax = Math.max(outMax, Math.abs(v));
  }
  return { sent: proc.port.sent.slice(before), outMax };
}

test('registers fx-meter', () => {
  assert.ok(registered.has('fx-meter'));
});

test('a 1 kHz sine at 0.5: peak 0.5 and RMS 0.3536 per channel, 30 levels a second, silent output', () => {
  const x = tone(SR, SR, { freq: 1000, amp: 0.5 });
  const { sent, outMax } = run(make({ rate: 30 }), x);
  const levels = sent.filter((m) => m.type === 'level');
  assert.equal(levels.length, 30);
  for (const m of levels) {
    for (const c of [0, 1]) {
      assert.ok(Math.abs(m.peak[c] - 0.5) <= 1e-3, `peak ${m.peak[c]}`);
      assert.ok(Math.abs(m.rms[c] - 0.5 / Math.SQRT2) <= 1e-3, `rms ${m.rms[c]}`);
    }
    assert.equal(m.clipped, 0);
    assert.equal(m.momentary, null, 'no loudness unless asked');
  }
  assert.equal(outMax, 0, 'the output block is all zeros');
});

test('the rate sets the window: 10 per second and 60 per second', () => {
  const x = tone(SR, SR, { freq: 440, amp: 0.25 });
  assert.equal(run(make({ rate: 10 }), x).sent.length, 10);
  assert.equal(run(make({ rate: 60 }), x).sent.length, 60);
  assert.equal(run(make({}), x).sent.length, 30, 'default 30');
});

test('the channels are metered separately', () => {
  const l = tone(SR / 10, SR, { freq: 1000, amp: 0.5 });
  const r = tone(SR / 10, SR, { freq: 1000, amp: 0.125 });
  const m = run(make({ rate: 30 }), l, r).sent[0];
  assert.ok(Math.abs(m.peak[0] - 0.5) <= 1e-3 && Math.abs(m.peak[1] - 0.125) <= 1e-3);
});

test('clipped counts the samples at or above full scale in the window', () => {
  const x = new Float32Array(1600);
  x[10] = 1;
  x[20] = -1.5;
  x[30] = 0.999;
  const y = new Float32Array(1600);
  y[40] = 1;
  const [m] = run(make({ rate: 30 }), x, y).sent;
  assert.equal(m.clipped, 3);
  assert.equal(m.peak[0], 1.5);
});

test('with loudness, momentary equals the loudness meter on the same samples', () => {
  const x = bursts(2 * SR, SR, { seed: 5, peak: 0.6 });
  const y = bursts(2 * SR, SR, { seed: 6, peak: 0.6 });
  const levels = run(make({ rate: 30, loudness: true }), x, y).sent;
  assert.equal(levels.length, 60);
  const ref = new LoudnessMeter(SR, 2, { integrated: false });
  let numbers = 0;
  levels.forEach((m, k) => {
    const end = (k + 1) * 1600;
    ref.push(x.subarray(k * 1600, end), y.subarray(k * 1600, end), 1600);
    assert.equal(m.momentary, ref.momentary, `window ${k}`);
    if (typeof m.momentary === 'number') numbers++;
  });
  assert.ok(numbers >= 50, 'momentary is a number once 400 ms have passed');
  assert.equal(levels[0].momentary, null, 'null before the first 400 ms');
});

test('an unconnected input meters as silence', () => {
  const x = tone(SR / 10, SR, { freq: 1000, amp: 0.5 });
  const { sent } = run(make({ rate: 30 }), x, x, { connected: () => false });
  assert.ok(sent.length > 0);
  for (const m of sent) assert.deepEqual([m.peak, m.rms, m.clipped], [[0, 0], [0, 0], 0]);
});

test('non-finite input is metered as silence and reported once per second', () => {
  const x = tone(Math.round(2.5 * SR), SR, { freq: 1000, amp: 0.5 });
  for (let s = 0; s < x.length; s += QUANTUM) x[s] = NaN;
  const { sent } = run(make({ rate: 30 }), x);
  const logs = sent.filter((m) => m.type === 'log');
  assert.equal(logs.length, 3);
  assert.equal(logs[0].level, 'warn');
  assert.equal(logs[0].message, 'meter: non-finite input ignored');
  assert.ok(logs[1].data.samples > 0);
  for (const m of sent.filter((v) => v.type === 'level')) assert.ok(Number.isFinite(m.rms[0]) && m.peak[0] <= 0.5 + 1e-6);
});

test('stop ends the processor', () => {
  const p = make({ rate: 30 });
  p.port.receive({ type: 'stop' });
  const out = [[new Float32Array(QUANTUM), new Float32Array(QUANTUM)]];
  assert.equal(p.process([[new Float32Array(QUANTUM), new Float32Array(QUANTUM)]], out), false);
});
