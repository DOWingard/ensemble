// In-page self-test of the effects package: real AudioWorklets on an
// OfflineAudioContext (no sound card is opened), real DOM for the racks. Browser only.
//   const { ok, checks } = await selfTest();   // checks: [{ name, ok, detail? }]
import { logger } from './log.js';
import { DEVICE_TYPES, loadModule } from './chain.js';
import { deviceTypes, getDevice } from './devices.js';
import { createChainRunner } from './offline.js';
import { StripGroup } from './align.js';
import { Strip } from './strip.js';
import { Rack, rackCount } from './rack.js';

const log = logger('fx.selftest');
const SR = 48000;

/** Seeded noise bursts in [-0.8, 0.8]: the same samples on every run. */
function bursts(n, seed) {
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.sin(Math.PI * ((i / (SR * 0.125)) % 1)) ** 2;
    x[i] = (rnd() * 2 - 1) * 0.8 * env;
  }
  return x;
}

const device = (uid, type, params = {}) => ({ uid, type, on: true, collapsed: false, params: { ...getDevice(type).defaultParams(), ...params } });

/** Render `connect(ctx)`'s output on an offline context of `frames` stereo frames. */
async function renderOffline(frames, build) {
  const ctx = new OfflineAudioContext(2, frames, SR);
  const done = await build(ctx);
  const buf = await ctx.startRendering();
  done?.();
  return [buf.getChannelData(0), buf.getChannelData(1)];
}

function source(ctx, l, r = l) {
  const buf = ctx.createBuffer(2, l.length, SR);
  buf.copyToChannel(l, 0);
  buf.copyToChannel(r, 1);
  const s = ctx.createBufferSource();
  s.buffer = buf;
  return s;
}

async function modulesLoad() {
  const bad = [];
  if (Object.keys(DEVICE_TYPES).join() !== deviceTypes().join()) bad.push('the UI loader map and the registry differ');
  for (const type of deviceTypes()) {
    const mod = await loadModule(type);
    if (!mod) bad.push(`${type}: did not load`);
    else if (mod.id !== type || mod.name !== getDevice(type).name || mod.processorName !== `fx-${type}`) bad.push(`${type}: disagrees with the registry`);
  }
  return { ok: bad.length === 0, detail: bad.length ? bad : undefined };
}

async function workletEqualsRunner() {
  const items = [device('e', 'eq8'), device('g', 'gate', { lookahead: 5 }), device('c', 'glue', { threshold: -30 }), device('s', 'saturator', { drive: 12 }), device('l', 'limiter', { gain: 6 })];
  const n = SR / 2;
  const x = bursts(n, 7);
  const y = bursts(n, 8);
  const runner = createChainRunner(items, SR);
  const frames = n + runner.latency;
  const refL = new Float32Array(frames);
  const refR = new Float32Array(frames);
  const inL = new Float32Array(frames);
  const inR = new Float32Array(frames);
  inL.set(x);
  inR.set(y);
  runner.process(inL, inR, refL, refR, frames);
  let latency = -1;
  const [l, r] = await renderOffline(frames, async (ctx) => {
    const strip = new Strip(ctx, { live: false, label: 'self-test' });
    await strip.setDevices(items);
    await strip.ready();
    latency = strip.latency;
    const s = source(ctx, x, y);
    s.connect(strip.input);
    strip.output.connect(ctx.destination);
    s.start(0);
    return () => strip.destroy();
  });
  let diff = 0;
  for (let i = 0; i < frames; i++) diff = Math.max(diff, Math.abs(l[i] - refL[i]), Math.abs(r[i] - refR[i]));
  return { ok: diff <= 1e-6 && latency === runner.latency, detail: { maxDiff: diff, latency, expected: runner.latency } };
}

async function stripsAligned() {
  const frames = 4096;
  const x = new Float32Array(frames);
  x[1000] = 1;
  let pads = null;
  const [l] = await renderOffline(frames, async (ctx) => {
    const group = new StripGroup();
    const a = new Strip(ctx, { live: false, label: 'self-test a' });
    const b = new Strip(ctx, { live: false, label: 'self-test b' });
    await a.setDevices([device('g', 'gate', { lookahead: 5 })]);
    await b.setDevices([]);
    group.add(a);
    group.add(b);
    pads = [a.pad, b.pad];
    const s = source(ctx, x);
    s.connect(a.input);
    s.connect(b.input);
    a.output.connect(ctx.destination);
    b.output.connect(ctx.destination);
    s.start(0);
    return () => {
      group.remove(a);
      group.remove(b);
      a.destroy();
      b.destroy();
    };
  });
  let at = 0;
  for (let i = 1; i < frames; i++) if (Math.abs(l[i]) > Math.abs(l[at])) at = i;
  let rest = 0;
  for (let i = 0; i < frames; i++) if (Math.abs(i - at) > 1) rest = Math.max(rest, Math.abs(l[i]));
  const ok = at === 1240 && Math.abs(l[at] - 2) <= 1e-3 && rest <= 1e-3 && pads?.[0] === 0 && pads?.[1] === 240;
  return { ok, detail: { peakAt: at, height: l[at], rest, pads } };
}

async function faderSilence() {
  const n = 8192;
  const x = bursts(n, 3);
  const out = {};
  for (const gain of [0, 0.5]) {
    const [l] = await renderOffline(n, async (ctx) => {
      const strip = new Strip(ctx, { live: false, gain, label: 'self-test fader' });
      await strip.ready();
      const s = source(ctx, x);
      s.connect(strip.input);
      strip.output.connect(ctx.destination);
      s.start(0);
      return () => strip.destroy();
    });
    let err = 0;
    for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(l[i] - gain * x[i]));
    out[gain] = err;
  }
  return { ok: out[0] === 0 && out[0.5] <= 1e-7, detail: { errorAtZero: out[0], errorAtHalf: out[0.5] } };
}

async function racksWithoutIds() {
  const before = rackCount();
  const box = document.createElement('div');
  const changes = [];
  const a = new Rack(box, { title: 'A', onChange: (items, change) => changes.push(change) });
  const b = new Rack(box, { title: 'B', onChange: () => changes.push('b') });
  const names = deviceTypes().map((t) => getDevice(t).name);
  const listed = (rack) => [...rack.el.querySelectorAll('.fx-rackadd option')].slice(1).map((o) => o.textContent);
  const bItems = b.items;
  a.addSelect.value = 'gate';
  a.addSelect.dispatchEvent(new Event('change'));
  const detail = {
    ids: box.querySelectorAll('[id]').length,
    listsA: listed(a).join() === names.join(),
    listsB: listed(b).join() === names.join(),
    addedToA: a.items.length === 1 && a.items[0].type === 'gate' && changes[0]?.kind === 'add',
    bUntouched: b.items === bItems && b.items.length === 0 && !changes.includes('b'),
  };
  a.destroy();
  b.destroy();
  detail.racksAfter = rackCount() - before;
  const ok = detail.ids === 0 && detail.listsA && detail.listsB && detail.addedToA && detail.bUntouched && detail.racksAfter === 0;
  return { ok, detail };
}

const CHECKS = [
  ['fx: the effect modules load', modulesLoad],
  ['fx: a chain in an AudioWorklet equals the offline runner', workletEqualsRunner],
  ['fx: parallel strips stay aligned', stripsAligned],
  ['fx: the fader at 0 is silent', faderSilence],
  ['fx: two racks mount without ids', racksWithoutIds],
];

export async function selfTest() {
  const t0 = performance.now();
  const checks = [];
  for (const [name, run] of CHECKS) {
    try {
      const r = await run();
      checks.push({ name, ok: r.ok, detail: r.detail });
      if (!r.ok) log.warn('self-test check failed', { check: name, detail: r.detail });
    } catch (err) {
      log.error('self-test check threw', { err, check: name });
      checks.push({ name, ok: false, detail: String(err?.stack || err) });
    }
  }
  const ok = checks.every((c) => c.ok);
  log.info('self-test finished', { ok, failed: checks.filter((c) => !c.ok).map((c) => c.name), ms: Math.round(performance.now() - t0) });
  return { ok, checks };
}
