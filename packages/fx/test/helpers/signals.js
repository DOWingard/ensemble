// Deterministic test signals: seeded noise, noise bursts with gaps, tones with
// raised-cosine fades and impulses. Every generator returns a fresh Float32Array.

/** Seeded uniform generator in [0, 1) (mulberry32). */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** White noise, uniform in [-amp, amp]. */
export function noise(n, { seed = 1, amp = 0.5 } = {}) {
  const r = rng(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (2 * r() - 1) * amp;
  return out;
}

/**
 * Noise bursts of random level and length separated by silences: exercises gates
 * opening and closing, compressors attacking and releasing, filters ringing out.
 * Each burst has 2 ms raised-cosine edges. `peak` scales the loudest burst.
 */
export function bursts(n, sampleRate, { seed = 7, peak = 0.8, minDb = -40 } = {}) {
  const r = rng(seed);
  const out = new Float32Array(n);
  const edge = Math.max(1, Math.round(0.002 * sampleRate));
  let i = Math.round(r() * 0.02 * sampleRate);
  while (i < n) {
    const len = Math.round((0.02 + r() * 0.13) * sampleRate);
    const amp = peak * Math.pow(10, (minDb * r()) / 20);
    for (let k = 0; k < len && i + k < n; k++) {
      const e = k < edge ? k / edge : k > len - edge ? (len - k) / edge : 1;
      const w = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, e));
      out[i + k] = (2 * r() - 1) * amp * w;
    }
    i += len + Math.round((0.01 + r() * 0.09) * sampleRate);
  }
  return out;
}

/** Sine of `freq` Hz with peak `amp`, start phase in radians, raised-cosine fades of `fade` seconds. */
export function tone(n, sampleRate, { freq = 997, amp = 1, phase = 0, fade = 0 } = {}) {
  const out = new Float32Array(n);
  const f = Math.round(fade * sampleRate);
  for (let i = 0; i < n; i++) {
    let w = 1;
    if (f > 0 && i < f) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / f);
    else if (f > 0 && i >= n - f) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / f);
    out[i] = amp * w * Math.sin((2 * Math.PI * freq * i) / sampleRate + phase);
  }
  return out;
}

/** Zeros with one sample of `amp` at index `at`. */
export function impulse(n, at, amp = 1) {
  const out = new Float32Array(n);
  out[at] = amp;
  return out;
}

/** Concatenate Float32Arrays. */
export function concat(...parts) {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Largest |a[i] - b[i]| over the common length. */
export function maxAbsDiff(a, b) {
  let m = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m || Number.isNaN(d)) m = Number.isNaN(d) ? Infinity : d;
  }
  return m;
}

/** Largest |x[i]|. */
export function peakAbs(x) {
  let m = 0;
  for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
  return m;
}
