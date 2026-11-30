// Keyframe tracks. A track holds one value over time; `set(t, value, dur, ease)` says "starting at
// t, travel from wherever the value is to `value` over `dur` seconds". Numbers and number arrays
// tween; strings and booleans switch at t.

export type Val = number | number[] | string | boolean;

const c1 = 1.70158;
export const EASE = {
  linear: (u: number) => u,
  in: (u: number) => u * u * u,
  out: (u: number) => 1 - Math.pow(1 - u, 3),
  inOut: (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
  /** Fast start, long settle. */
  snap: (u: number) => 1 - Math.pow(1 - u, 5),
  /** Overshoots the target, then settles back. */
  back: (u: number) => 1 + (c1 + 1) * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2),
  /** Pulls back before going. */
  anticipate: (u: number) => (c1 + 1) * u * u * u - c1 * u * u,
  bounce: (u: number) => {
    const n = 7.5625;
    const d = 2.75;
    if (u < 1 / d) return n * u * u;
    if (u < 2 / d) return n * (u -= 1.5 / d) * u + 0.75;
    if (u < 2.5 / d) return n * (u -= 2.25 / d) * u + 0.9375;
    return n * (u -= 2.625 / d) * u + 0.984375;
  },
  /** Springy settle with a couple of wobbles. */
  spring: (u: number) => 1 - Math.cos(u * Math.PI * 3.5) * Math.exp(-u * 5),
} as const;

export type Ease = keyof typeof EASE | ((u: number) => number);

const easeFn = (e: Ease) => (typeof e === 'function' ? e : EASE[e]);

interface Key<T> {
  t: number;
  dur: number;
  value: T;
  ease: (u: number) => number;
  from?: T;
}

function lerp<T extends Val>(a: T, b: T, u: number): T {
  if (typeof a === 'number' && typeof b === 'number') return (a + (b - a) * u) as T;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((v, i) => v + ((b[i] ?? v) - v) * u) as T;
  return b;
}

export class Track<T extends Val> {
  private keys: Key<T>[] = [];
  private resolved = true;

  constructor(readonly initial: T) {}

  set(t: number, value: T, dur = 0, ease: Ease = 'inOut'): this {
    this.keys.push({t, dur: Math.max(0, dur), value, ease: easeFn(ease)});
    this.keys.sort((a, b) => a.t - b.t);
    this.resolved = false;
    return this;
  }

  get empty(): boolean {
    return this.keys.length === 0;
  }

  /** Time the last key finishes. */
  get end(): number {
    return this.keys.reduce((m, k) => Math.max(m, k.t + k.dur), 0);
  }

  private upTo(n: number, t: number): T {
    let i = -1;
    for (let j = 0; j < n; j++) if (this.keys[j].t <= t) i = j;
    if (i < 0) return this.initial;
    const k = this.keys[i];
    if (k.dur <= 0 || t >= k.t + k.dur) return k.value;
    return lerp(k.from as T, k.value, k.ease((t - k.t) / k.dur));
  }

  at(t: number): T {
    if (!this.resolved) {
      // Each key starts from the value the earlier keys give at its start time.
      for (let i = 0; i < this.keys.length; i++) this.keys[i].from = this.upTo(i, this.keys[i].t);
      this.resolved = true;
    }
    return this.upTo(this.keys.length, t);
  }
}
