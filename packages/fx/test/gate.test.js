import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gate, defaultParams, sanitizeParams, lookaheadSamples, gateShape, floorGain, FLOOR_OFF } from '../src/gate/dsp.js';
import gateModule from '../src/gate/index.js';
import { Chain } from '../src/chain.js';

const FS = 48000;
const near = (a, b, tol, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} vs ${b} (tol ${tol})`);
const dbAmp = (d) => 10 ** (d / 20);
const P = (o = {}) => ({ ...defaultParams(), ...o });
const constant = (v, n) => new Float32Array(n).fill(v);
const sine = (f, amp, n, phase = 0) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / FS + phase));
const concat = (...xs) => {
  const out = new Float32Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) out.set(x, o), (o += x.length);
  return out;
};

/** Run a mono signal (same on L and R) in 128-sample blocks; returns output L. */
function run(g, sig) {
  const out = new Float32Array(sig.length);
  const outR = new Float32Array(sig.length);
  for (let i = 0; i < sig.length; i += 128) {
    const n = Math.min(128, sig.length - i);
    g.process(sig.subarray(i, i + n), sig.subarray(i, i + n), out.subarray(i, i + n), outR.subarray(i, i + n), n);
  }
  return out;
}

/** Run one sample at a time, recording gain and open state per sample. */
function trace(g, sig) {
  const out = new Float32Array(sig.length);
  const gain = new Float64Array(sig.length);
  const open = new Uint8Array(sig.length);
  const o2 = new Float32Array(1);
  for (let i = 0; i < sig.length; i++) {
    g.process(sig.subarray(i, i + 1), sig.subarray(i, i + 1), out.subarray(i, i + 1), o2, 1);
    gain[i] = g.gain;
    open[i] = g.open ? 1 : 0;
  }
  return { out, gain, open };
}

test('sanitizeParams clamps, snaps stepped values and reports fixed keys', () => {
  const { params, fixed } = sanitizeParams({
    ...defaultParams(),
    threshold: -99,
    return: 30,
    attack: 0,
    hold: NaN,
    release: 5000,
    floor: -120,
    lookahead: 4,
    scHpf: 100,
    flip: 'yes',
  });
  assert.equal(params.threshold, -80);
  assert.equal(params.return, 24);
  assert.equal(params.attack, 0.02);
  assert.equal(params.hold, defaultParams().hold);
  assert.equal(params.release, 3000);
  assert.equal(params.floor, FLOOR_OFF);
  assert.equal(params.lookahead, 5);
  assert.equal(params.scHpf, 80);
  assert.equal(params.flip, false);
  assert.deepEqual(new Set(fixed), new Set(['threshold', 'return', 'attack', 'hold', 'release', 'floor', 'lookahead', 'scHpf', 'flip']));
  assert.deepEqual(sanitizeParams(defaultParams()).fixed, []);
  assert.deepEqual(sanitizeParams(null).params, defaultParams());
  assert.deepEqual(sanitizeParams({}).fixed, []);
});

test('defaults: floor -inf, threshold -50 dB, no lookahead', () => {
  const d = defaultParams();
  assert.equal(d.threshold, -50);
  assert.equal(d.floor, FLOOR_OFF);
  assert.equal(floorGain(d.floor), 0);
  assert.equal(d.lookahead, 0);
  assert.equal(gateShape(0), 0);
  assert.equal(gateShape(1), 1);
  near(gateShape(0.5), 0.5, 1e-15);
});

test('signal below threshold is exactly zero, including after the gate has been open', () => {
  const quiet = sine(220, dbAmp(-60), FS / 2);
  const out = run(new Gate(FS, P({ threshold: -40 })), quiet);
  assert.ok(out.every((x) => Object.is(x, 0)), 'never-opened gate outputs +0');

  const g = new Gate(FS, P({ threshold: -40, hold: 20, release: 100 }));
  const out2 = run(g, concat(sine(220, 0.5, FS / 4), quiet));
  const tail = out2.subarray(out2.length - FS / 10);
  assert.ok(tail.every((x) => Object.is(x, 0)), 'released gate outputs +0');
  assert.equal(g.open, false);
  assert.equal(g.gain, 0);
});

test('signal above threshold passes at exactly unity after the attack', () => {
  const sig = sine(440, 0.5, 4800);
  const out = run(new Gate(FS, P({ threshold: -40, attack: 1 })), sig);
  for (let i = 60; i < sig.length; i++) assert.equal(out[i], sig[i]);
});

test('hysteresis: a level between close and open thresholds keeps the current state', () => {
  const mid = constant(dbAmp(-43), FS); // threshold -40, return 6 -> closes below -46
  const closed = new Gate(FS, P({ threshold: -40, return: 6, hold: 0 }));
  const o1 = run(closed, mid);
  assert.equal(closed.open, false);
  assert.ok(o1.every((x) => x === 0));

  const opened = new Gate(FS, P({ threshold: -40, return: 6, hold: 0 }));
  const o2 = run(opened, concat(constant(dbAmp(-20), FS / 10), mid));
  assert.equal(opened.open, true);
  assert.equal(o2[o2.length - 1], mid[0]);

  // Below the close threshold it does close.
  run(opened, constant(dbAmp(-50), FS / 2));
  assert.equal(opened.open, false);
});

test('hold keeps the gate open for the hold time after the level drops', () => {
  const sig = concat(constant(0.5, FS / 10), new Float32Array(FS));
  const closeAt = (hold) => trace(new Gate(FS, P({ threshold: -40, hold })), sig).open.indexOf(0, FS / 10);
  const c0 = closeAt(0);
  const c200 = closeAt(200);
  assert.ok(c0 > FS / 10, 'closes after the drop');
  near(c200 - c0, 0.2 * FS, 1, 'hold duration');
});

test('attack and release ramps have the set durations and a raised-cosine shape', () => {
  const atk = 10; // ms
  const rel = 50; // ms
  const sig = concat(constant(0.5, FS / 10), new Float32Array(FS / 5));
  const { gain, open } = trace(new Gate(FS, P({ threshold: -40, attack: atk, release: rel, hold: 0 })), sig);
  const A = (atk / 1000) * FS;
  const fullAt = gain.indexOf(1);
  near(fullAt + 1, A, 2, 'attack samples');
  near(gain[A / 2 - 1], 0.5, 0.01, 'attack midpoint');
  near(gain[Math.round(A / 4) - 1], 0.5 - 0.5 * Math.cos(Math.PI / 4), 0.01, 'raised cosine quarter point');
  const closeAt = open.indexOf(0, 10);
  const zeroAt = gain.indexOf(0, closeAt);
  near(zeroAt - closeAt + 1, (rel / 1000) * FS, 2, 'release samples');
  // Monotonic, no steps larger than the raised cosine's steepest slope.
  const maxStep = (Math.PI / 2) / A;
  for (let i = 1; i < A; i++) assert.ok(gain[i] - gain[i - 1] <= maxStep + 1e-9, `attack step at ${i}`);
});

test('flip passes only what is below the threshold', () => {
  const quiet = sine(220, dbAmp(-60), FS / 4);
  const loud = sine(220, 0.5, FS / 2);
  const gq = new Gate(FS, P({ threshold: -40, flip: true }));
  const oq = run(gq, quiet);
  for (let i = 0; i < quiet.length; i++) assert.equal(oq[i], quiet[i]);
  const gl = new Gate(FS, P({ threshold: -40, flip: true, release: 50 }));
  const ol = run(gl, loud);
  assert.ok(ol.subarray(FS / 10).every((x) => x === 0), 'loud signal muted');
});

test('floor -20 dB attenuates a closed gate by 20 dB; floor changes glide', () => {
  const quiet = sine(220, dbAmp(-60), FS / 4);
  const g = new Gate(FS, P({ threshold: -40, floor: -20 }));
  const out = run(g, quiet);
  for (let i = 100; i < quiet.length; i += 97) if (Math.abs(quiet[i]) > 1e-5) near(out[i] / quiet[i], 0.1, 1e-6, `ratio at ${i}`);

  const g2 = new Gate(FS, P({ threshold: -40, floor: -80 }));
  const dc = constant(dbAmp(-60), FS / 2);
  run(g2, dc.subarray(0, 1000));
  g2.setParams(P({ threshold: -40, floor: 0 }));
  const o2 = run(g2, dc);
  let maxStep = 0;
  for (let i = 1; i < o2.length; i++) maxStep = Math.max(maxStep, Math.abs(o2[i] - o2[i - 1]));
  assert.ok(maxStep < dc[0] * 0.01, `floor step ${maxStep}`);
  near(o2[o2.length - 1], dc[0], 1e-7);
});

test('lookahead delays the audio by exactly L samples and the gate is open at the delayed onset', () => {
  const L = lookaheadSamples(5, FS);
  assert.equal(L, 240);
  const onset = 1000;
  const sig = concat(new Float32Array(onset), sine(440, 0.5, FS / 4, 0.3));
  const { out, gain } = trace(new Gate(FS, P({ threshold: -40, lookahead: 5, attack: 1 })), sig);
  for (let i = 0; i < onset + L; i++) assert.equal(out[i], 0, `pre-onset sample ${i}`);
  assert.ok(gain[onset + L] > 0.99, `gain at delayed onset ${gain[onset + L]}`);
  for (let i = onset + L; i < sig.length; i++) assert.equal(out[i], sig[i - L], `delayed sample ${i}`);

  // Without lookahead the same attack is still ramping at the onset.
  const t0 = trace(new Gate(FS, P({ threshold: -40, lookahead: 0, attack: 1 })), sig);
  assert.ok(t0.gain[onset] < 0.05);
});

test('sidechain HPF keeps sub-bass rumble from opening the gate', () => {
  const rumble = sine(30, dbAmp(-30), FS);
  const off = new Gate(FS, P({ threshold: -40, scHpf: 0 }));
  run(off, rumble);
  assert.equal(off.open, true);
  const on = new Gate(FS, P({ threshold: -40, scHpf: 150 }));
  run(on, rumble);
  assert.equal(on.open, false);
  const voice = new Gate(FS, P({ threshold: -40, scHpf: 150 }));
  run(voice, sine(1000, dbAmp(-30), FS / 4));
  assert.equal(voice.open, true);
});

test('low-frequency tone does not chatter with the default hold', () => {
  const g = new Gate(FS, P({ threshold: -40 }));
  const { open } = trace(g, sine(60, dbAmp(-30), FS / 2));
  const first = open.indexOf(1);
  assert.ok(first >= 0);
  assert.ok(open.subarray(first).every((x) => x === 1), 'stays open through zero crossings');
});

test('NaN/Inf input is zeroed and counted; state recovers', () => {
  const g = new Gate(FS, P({ threshold: -40 }));
  const sig = sine(500, 0.5, 512);
  sig[100] = NaN;
  sig[200] = Infinity;
  const o = new Float32Array(512);
  const bad = g.process(sig, sig, o, new Float32Array(512), 512);
  assert.equal(bad, 4); // two bad samples on each of L and R
  assert.ok(o.every(Number.isFinite));
  assert.equal(o[100], 0);
  const after = run(g, sine(500, 0.5, 4096));
  assert.ok(after.every(Number.isFinite));
  assert.ok(Number.isFinite(g.env) && Number.isFinite(g.phi));
  assert.equal(after[4000], sine(500, 0.5, 4096)[4000]);
});

test('corrupted state is reset and the block output is silenced', () => {
  const g = new Gate(FS, defaultParams());
  g.phi = NaN;
  const sig = sine(500, 0.5, 128);
  const o = new Float32Array(128);
  const bad = g.process(sig, sig, o, new Float32Array(128), 128);
  assert.ok(bad > 0);
  assert.ok(o.every((x) => x === 0));
  assert.equal(g.phi, 0);
});

test('meters report peaks, detector level, minimum gain and state', () => {
  const g = new Gate(FS, P({ threshold: -40 }));
  run(g, sine(1000, 0.5, FS / 10));
  const m = g.takeMeters();
  near(m.inPeak, 20 * Math.log10(0.5), 0.01);
  assert.equal(m.open, true);
  assert.equal(m.gain, -Infinity); // started closed within this window
  run(g, sine(1000, 0.5, 4800));
  const m2 = g.takeMeters();
  near(m2.gain, 0, 1e-9);
  near(m2.outPeak, m2.inPeak, 0.01);
  run(g, new Float32Array(FS));
  const m3 = g.takeMeters();
  assert.equal(m3.open, false);
  assert.equal(m3.outPeak, -Infinity);
  assert.equal(m3.gain, -Infinity);
  assert.equal(m3.env, -Infinity);
});

test('latency depends on lookahead and sample rate; Chain sums numeric and function latencies', () => {
  assert.equal(gateModule.latency({ lookahead: 5 }, 48000), 240);
  assert.equal(gateModule.latency({ lookahead: 1 }, 44100), 44);
  assert.equal(gateModule.latency({ lookahead: 0 }, 48000), 0);
  assert.equal(gateModule.latency({}, 48000), 0);
  assert.equal(gateModule.latency(undefined, 48000), 0);
  assert.equal(gateModule.latency({ lookahead: 4 }, 48000), 240, 'unsnapped value matches what the DSP uses');

  const fake = {
    ctx: { sampleRate: 48000 },
    slots: new Map([
      ['a', { mod: gateModule }],
      ['b', { mod: { latency: 0.5 } }],
      ['c', { mod: { latency: 0 } }],
      ['d', { mod: gateModule }],
    ]),
  };
  const devices = [
    { uid: 'a', type: 'gate', on: true, params: P({ lookahead: 5 }) },
    { uid: 'b', type: 'saturator', on: true, params: {} },
    { uid: 'c', type: 'eq8', on: true, params: {} },
    { uid: 'd', type: 'gate', on: false, params: P({ lookahead: 5 }) },
  ];
  assert.equal(Chain.prototype.latency.call(fake, devices), 240.5);
});
