// Noise gate DSP: stereo-linked, hysteresis, hold, optional lookahead and a
// sidechain high-pass on the detector.
//
// Detector: linked peak max(|L|,|R|) (after the optional sidechain HPF) with
// instantaneous attack and a fixed ~10 ms release. Without the release, the
// level of a low-frequency tone would fall below the close threshold at every
// zero crossing and the gate would chatter.
//
// State machine (thresholds compared in the linear domain):
//   closed -> open    when env >  threshold
//   open: the hold counter restarts whenever env >= threshold - return; once env
//   stays below that for `hold`, the gate closes. Levels between the two
//   thresholds therefore keep whatever state the gate is already in.
//
// Gain: a phase phi in [0, 1] moves linearly up at 1/attackSamples while open and
// down at 1/releaseSamples while closed. The applied shape is the raised cosine
// s = (1 - cos(pi * phi)) / 2, which has zero slope at both ends (no clicks) and
// still reaches 0 or 1 in exactly the set attack/release time.
//   gain = floor + (1 - floor) * s        (flip: s -> 1 - s)
// floor = 0 when the floor parameter is at its bottom (-inf), so a closed gate
// outputs exact zeros.
//
// Lookahead delays the audio by L samples through a ring buffer while the
// detector sees the undelayed input, so the gate is already open when the
// delayed onset reaches the output.

export const LOOKAHEADS_MS = [0, 1, 5];
export const SC_HPF_HZ = [0, 80, 150];
export const FLOOR_OFF = -80; // floor at this value means -inf (gain exactly 0)
export const LIMITS = {
  threshold: [-80, 0],
  return: [0, 24],
  attack: [0.02, 150],
  hold: [0, 1000],
  release: [1, 3000],
  floor: [FLOOR_OFF, 0],
};

const DB = 20 / Math.LN10; // ln -> dB
const DET_TAU = 0.01; // detector release time constant, s
const FLOOR_TAU = 0.02; // floor parameter smoothing time constant, s
const BW4_Q = [0.541196100146197, 1.3065629648763766]; // 4th-order Butterworth as two biquads

export function defaultParams() {
  return {
    threshold: -50,
    return: 3,
    attack: 0.1,
    hold: 20,
    release: 100,
    floor: FLOOR_OFF,
    flip: false,
    lookahead: 0,
    scHpf: 0,
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toDb = (x) => (x > 1e-10 ? Math.log(x) * DB : -Infinity);
const dbToLin = (d) => Math.exp(d / DB);
const nearest = (list, v) => {
  let best = list[0];
  let bd = Infinity;
  for (const x of list) {
    const d = Math.abs(x - v);
    if (d < bd) (bd = d), (best = x);
  }
  return best;
};

/**
 * Validate and snap a params object. Returns { params, fixed } where fixed lists
 * keys that were present but invalid or out of range and had to be replaced.
 */
export function sanitizeParams(p) {
  const d = defaultParams();
  const src = p && typeof p === 'object' ? p : {};
  const out = {};
  const fixed = [];
  const num = (k, fn) => {
    const v = src[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      if (v !== undefined) fixed.push(k);
      out[k] = d[k];
      return;
    }
    const s = fn(v);
    if (s !== v) fixed.push(k);
    out[k] = s;
  };
  for (const k of Object.keys(LIMITS)) num(k, (v) => clamp(v, ...LIMITS[k]));
  num('lookahead', (v) => nearest(LOOKAHEADS_MS, v));
  num('scHpf', (v) => nearest(SC_HPF_HZ, v));
  if (typeof src.flip === 'boolean') out.flip = src.flip;
  else {
    if (src.flip !== undefined) fixed.push('flip');
    out.flip = d.flip;
  }
  return { params: out, fixed };
}

/** Lookahead delay in whole samples for a (possibly unsnapped) lookahead in ms. */
export function lookaheadSamples(ms, sampleRate) {
  const v = typeof ms === 'number' && Number.isFinite(ms) ? nearest(LOOKAHEADS_MS, ms) : 0;
  return Math.round((v / 1000) * sampleRate);
}

/** Linear floor gain for a floor in dB; the bottom of the range is -inf. */
export const floorGain = (db) => (db <= FLOOR_OFF ? 0 : dbToLin(db));

/** Raised-cosine gate shape for phase phi in [0, 1]. */
export const gateShape = (phi) => (phi <= 0 ? 0 : phi >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * phi));

/** RBJ-cookbook high-pass biquad coefficients, normalised by a0: [b0, b1, b2, a1, a2]. */
export function hpfCoeffs(f, Q, fs) {
  const w0 = (2 * Math.PI * Math.min(f, fs * 0.45)) / fs;
  const c = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Q);
  const a0 = 1 + alpha;
  return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0];
}

export class Gate {
  constructor(sampleRate, params) {
    if (!(sampleRate > 0)) throw new Error(`Gate: invalid sampleRate ${sampleRate}`);
    this.fs = sampleRate;
    this.aDet = Math.exp(-1 / (DET_TAU * sampleRate));
    this.aFloor = 1 - Math.exp(-1 / (FLOOR_TAU * sampleRate));
    // Ring buffers sized for the longest lookahead so changing it never allocates.
    this.ringN = lookaheadSamples(LOOKAHEADS_MS[LOOKAHEADS_MS.length - 1], sampleRate) + 1;
    this.ringL = new Float32Array(this.ringN);
    this.ringR = new Float32Array(this.ringN);
    this.hp = new Float64Array(10); // 2 stages x [b0 b1 b2 a1 a2]
    this.z = new Float64Array(8); // 2 channels x 2 stages x [z1 z2]
    this.hpOn = false;
    this.hpFreq = 0;
    this.meter = { inPeak: -Infinity, outPeak: -Infinity, env: -Infinity, gain: 0, open: false };
    this.lastFixed = this.setParams(params ?? defaultParams());
    this.reset();
  }

  /** Set new targets; the floor glides per sample. Returns the sanitised keys. */
  setParams(p) {
    const { params, fixed } = sanitizeParams(p);
    this.params = params;
    this.thrLin = dbToLin(params.threshold);
    this.closeLin = dbToLin(params.threshold - params.return);
    this.upStep = 1 / Math.max(1, (params.attack / 1000) * this.fs);
    this.downStep = 1 / Math.max(1, (params.release / 1000) * this.fs);
    this.holdN = Math.round((params.hold / 1000) * this.fs);
    this.tFloor = floorGain(params.floor);
    this.flip = params.flip;
    this.la = lookaheadSamples(params.lookahead, this.fs);
    const f = params.scHpf;
    if (f > 0 && f !== this.hpFreq) {
      for (let s = 0; s < 2; s++) this.hp.set(hpfCoeffs(f, BW4_Q[s], this.fs), s * 5);
      if (!this.hpOn) this.z.fill(0);
    }
    this.hpOn = f > 0;
    this.hpFreq = f;
    return fixed;
  }

  /** Clear detector, gate, delay and filter state; snap the floor to its target. */
  reset() {
    this.env = 0;
    this.open = false;
    this.holdLeft = 0;
    this.phi = 0;
    this.floor = this.tFloor;
    this.gain = this.flip ? 1 : this.floor;
    this.w = 0;
    this.ringL.fill(0);
    this.ringR.fill(0);
    this.z.fill(0);
    this.resetMeters();
  }

  resetMeters() {
    this.mInPk = 0;
    this.mOutPk = 0;
    this.mGainMin = Infinity;
  }

  /** Fill and return the reusable meter snapshot (dB values) and start a new window. */
  takeMeters() {
    const m = this.meter;
    m.inPeak = toDb(this.mInPk);
    m.outPeak = toDb(this.mOutPk);
    m.env = toDb(this.env);
    m.gain = toDb(this.mGainMin === Infinity ? this.gain : this.mGainMin);
    m.open = this.open;
    this.resetMeters();
    return m;
  }

  /**
   * Process n samples. Input and output arrays may alias (each input sample is
   * read before its output slot is written). Returns the number of non-finite
   * events (non-finite input samples zeroed, or a state reset); 0 normally.
   */
  process(inL, inR, outL, outR, n) {
    const thrLin = this.thrLin, closeLin = this.closeLin, holdN = this.holdN;
    const up = this.upStep, down = this.downStep, aDet = this.aDet, aF = this.aFloor;
    const tFloor = this.tFloor, flip = this.flip, la = this.la;
    const ringL = this.ringL, ringR = this.ringR, ringN = this.ringN;
    const hpOn = this.hpOn, hp = this.hp, z = this.z;
    const b00 = hp[0], b01 = hp[1], b02 = hp[2], a01 = hp[3], a02 = hp[4];
    const b10 = hp[5], b11 = hp[6], b12 = hp[7], a11 = hp[8], a12 = hp[9];
    let env = this.env, open = this.open, holdLeft = this.holdLeft, phi = this.phi;
    let floor = this.floor, gain = this.gain, w = this.w;
    let inPk = this.mInPk, outPk = this.mOutPk, gMin = this.mGainMin;
    let bad = 0;

    for (let i = 0; i < n; i++) {
      let l = inL[i];
      let r = inR[i];
      // x - x is NaN exactly when x is NaN or +/-Infinity.
      if (l - l !== 0) (l = 0), bad++;
      if (r - r !== 0) (r = 0), bad++;

      let dl = l;
      let dr = r;
      if (hpOn) {
        // Transposed direct form II, two cascaded stages per channel.
        let y = b00 * dl + z[0];
        z[0] = b01 * dl - a01 * y + z[1];
        z[1] = b02 * dl - a02 * y;
        dl = b10 * y + z[2];
        z[2] = b11 * y - a11 * dl + z[3];
        z[3] = b12 * y - a12 * dl;
        y = b00 * dr + z[4];
        z[4] = b01 * dr - a01 * y + z[5];
        z[5] = b02 * dr - a02 * y;
        dr = b10 * y + z[6];
        z[6] = b11 * y - a11 * dr + z[7];
        z[7] = b12 * y - a12 * dr;
      }
      const al = dl < 0 ? -dl : dl;
      const ar = dr < 0 ? -dr : dr;
      const lvl = al > ar ? al : ar;
      env = lvl >= env ? lvl : lvl + aDet * (env - lvl);

      if (env >= closeLin) holdLeft = holdN;
      if (open) {
        if (env < closeLin) {
          if (holdLeft > 0) holdLeft--;
          else open = false;
        }
      } else if (env > thrLin) open = true;

      if (open) {
        if (phi < 1) phi = phi + up >= 1 ? 1 : phi + up;
      } else if (phi > 0) phi = phi - down <= 0 ? 0 : phi - down;

      floor += (tFloor - floor) * aF;
      let s = phi <= 0 ? 0 : phi >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * phi);
      if (flip) s = 1 - s;
      gain = floor + (1 - floor) * s;
      if (gain < gMin) gMin = gain;

      ringL[w] = l;
      ringR[w] = r;
      let rd = w - la;
      if (rd < 0) rd += ringN;
      // "+ 0" turns -0 into +0 so a fully closed gate outputs true zeros.
      const ol = ringL[rd] * gain + 0;
      const or = ringR[rd] * gain + 0;
      if (++w === ringN) w = 0;
      outL[i] = ol;
      outR[i] = or;

      const il = l < 0 ? -l : l;
      const ir = r < 0 ? -r : r;
      if (il > inPk) inPk = il;
      if (ir > inPk) inPk = ir;
      const pl = ol < 0 ? -ol : ol;
      const pr = or < 0 ? -or : or;
      if (pl > outPk) outPk = pl;
      if (pr > outPk) outPk = pr;
    }

    // Snap a settled floor glide (a glide towards 0 would otherwise end in
    // subnormals) and flush detector/filter state decaying towards that range.
    if ((floor > tFloor ? floor - tFloor : tFloor - floor) < 1e-9) floor = tFloor;
    if (env < 1e-12) env = 0;
    for (let j = 0; j < 8; j++) if (z[j] < 1e-25 && z[j] > -1e-25) z[j] = 0;

    this.env = env;
    this.open = open;
    this.holdLeft = holdLeft;
    this.phi = phi;
    this.floor = floor;
    this.gain = gain;
    this.w = w;
    this.mInPk = inPk;
    this.mOutPk = outPk;
    this.mGainMin = gMin;

    const zs = z[0] + z[1] + z[2] + z[3] + z[4] + z[5] + z[6] + z[7];
    if (!Number.isFinite(env + phi + floor + gain + zs)) {
      this.reset();
      for (let i = 0; i < n; i++) (outL[i] = 0), (outR[i] = 0);
      bad++;
    }
    return bad;
  }
}

/** Uniform descriptor: what the registry, the worklet processor and the offline runner use. */
export const device = Object.freeze({
  type: 'gate',
  name: 'Gate',
  defaultParams,
  sanitizeParams: (p) => sanitizeParams(p).params,
  latency: (p, sampleRate) => lookaheadSamples(p?.lookahead, sampleRate),
  soundParams: (p) => p,
  createDsp(sampleRate, params) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`Gate: invalid sampleRate ${sampleRate}`);
    const core = new Gate(sampleRate, params);
    return {
      type: 'gate',
      core,
      process: (inL, inR, outL, outR, n) => core.process(inL, inR, outL, outR, n),
      reset: () => core.reset(),
      setParams: (p) => {
        core.setParams(p);
      },
    };
  },
});
