// The output safety stage of the mix: after the master chain, the sound always passes a limiter
// that holds it under −1 dBFS, so an export never clips whatever the faders and effects do. It is
// not a device of the master chain (that chain starts empty and the creator owns it) and cannot be
// removed.
//
// The limiting itself is the effects package's limiter, run with the fixed settings below; this
// module only fixes those settings, says how late the stage makes the sound, and counts what the
// limiter did. The viewer runs the same limiter with the same settings in its audio graph.
import {DEVICES, type LimiterParams} from '@ensemble/fx';
import {MIX_RATE} from './audioMix';

/** Bump when the settings below change, so cached mixes are made again. (A change of the limiter's
 * own sound is covered by the effects package's version.) */
export const LIMITER_VERSION = 1;

/** No input gain, a ceiling of −1 dBFS, 80 ms release, 1 ms look-ahead. */
export const LIMITER_PARAMS: Readonly<LimiterParams> = Object.freeze({gain: 0, ceiling: -1, release: 80, lookahead: 1});

/** The ceiling as an amplitude. */
export const LIMITER_CEILING = 10 ** (LIMITER_PARAMS.ceiling / 20);

/** Frames the stage delays the sound at `sampleRate`. */
export const limiterLookahead = (sampleRate: number): number => Math.round(DEVICES.limiter.latency(LIMITER_PARAMS, sampleRate));

/** Frames the stage delays the mix (48: 1 ms at 48 kHz). */
export const LIMITER_LOOKAHEAD = limiterLookahead(MIX_RATE);

/** The limiter as a one-device effect chain, for whatever builds its audio graph from chains. */
export const limiterDevice = () => ({uid: 'safety-limiter', type: 'limiter' as const, on: true, collapsed: false, params: {...LIMITER_PARAMS}});

type LimiterCore = {takeMeters(): {gr: number}};

/**
 * The safety limiter over blocks of frames. The output is the input `lookahead` frames later;
 * while nothing exceeds the ceiling it is that input bit for bit. `limitedDb` is the largest
 * reduction so far in dB and `limitedFrames` the number of frames the limiter changed.
 */
export class SafetyLimiter {
  readonly lookahead: number;
  limitedDb = 0;
  limitedFrames = 0;
  private readonly dsp;
  // The last `lookahead` input frames: what the output is compared with to tell which frames changed.
  private readonly heldL: Float32Array;
  private readonly heldR: Float32Array;
  private pos = 0;
  private wasL = new Float32Array(0);
  private wasR = new Float32Array(0);

  constructor(sampleRate: number = MIX_RATE) {
    this.dsp = DEVICES.limiter.createDsp(sampleRate, LIMITER_PARAMS);
    this.lookahead = limiterLookahead(sampleRate);
    this.heldL = new Float32Array(this.lookahead);
    this.heldR = new Float32Array(this.lookahead);
  }

  /** Limits `n` frames from in to out; in and out may be the same arrays (`outL` must differ from
   * `outR`). Returns how many samples were not numbers (they are treated as silence). */
  process(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array, n: number): number {
    if (this.wasL.length < n) {
      this.wasL = new Float32Array(n);
      this.wasR = new Float32Array(n);
    }
    const {heldL, heldR, wasL, wasR, lookahead} = this;
    let p = this.pos;
    for (let i = 0; i < n; i++) {
      const l = inL[i];
      const r = inR[i];
      wasL[i] = heldL[p];
      wasR[i] = heldR[p];
      // x − x is 0 exactly for a finite x.
      heldL[p] = l - l === 0 ? l : 0;
      heldR[p] = r - r === 0 ? r : 0;
      if (++p === lookahead) p = 0;
    }
    this.pos = p;
    const bad = this.dsp.process(inL, inR, outL, outR, n);
    let changed = 0;
    for (let i = 0; i < n; i++) if (outL[i] !== wasL[i] || outR[i] !== wasR[i]) changed++;
    this.limitedFrames += changed;
    const reduced = (this.dsp.core as LimiterCore).takeMeters().gr;
    if (reduced > this.limitedDb) this.limitedDb = reduced;
    return bad;
  }

  /** Back to silence, with the counts cleared. */
  reset(): void {
    this.dsp.reset();
    this.heldL.fill(0);
    this.heldR.fill(0);
    this.pos = 0;
    this.limitedDb = 0;
    this.limitedFrames = 0;
  }
}
