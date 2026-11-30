// A strict TypeScript program that uses every entry of the package as a host would.
// It is only compiled (npm run typecheck), never run.
import {
  DEVICES,
  deviceTypes,
  getDevice,
  FX_DSP_VERSION,
  isGroup,
  newUid,
  flattenChain,
  activeDevices,
  normalizeChain,
  sanitizeChain,
  chainLatency,
  chainSignature,
  walk,
  resolveSelection,
  moveItems,
  groupItems,
  ungroupItems,
  removeItem,
  signature,
  addDevice,
  setDeviceParams,
  setItemOn,
  setItemCollapsed,
  renameGroup,
  removeItems,
  effectiveOn,
  nextGroupName,
  diffChains,
  alignStrips,
  StripGroup,
  FADER_TAU,
  dbToGain,
  gainToDb,
  faderToGain,
  gainToFader,
  formatGainDb,
  createChainRunner,
  ChainRunner,
  OfflineStrip,
  ABSOLUTE_GATE,
  RELATIVE_GATE,
  kWeighting,
  LoudnessMeter,
  measureLoudness,
  truePeak,
  signalStats,
  matchGains,
  setLogger,
  logger,
  type DeviceType,
  type Device,
  type Group,
  type Item,
  type FlatDevice,
  type GateParams,
  type LimiterParams,
  type ParamsOf,
  type DeviceDescriptor,
  type Dsp,
  type LoudnessResult,
  type Biquad,
  type FxLogSink,
  type FxLogger,
  type Alignable,
} from '@ensemble/fx';
import { Chain, DEVICE_TYPES, loadModule, loadProcessor, createFxNode, deviceFrame, Strip, StripGroup as WebStripGroup, alignStrips as webAlign, type DeviceModule, type StripLevel, type StripOptions } from '@ensemble/fx/web';
import { Rack, rackCount, type RackChange, type RackOptions } from '@ensemble/fx/rack';

// ---- the chain a host stores -------------------------------------------------

const gate: Device<'gate'> = { uid: newUid(), type: 'gate', on: true, collapsed: false, params: DEVICES.gate.defaultParams() };
const lookahead: GateParams['lookahead'] = gate.params.lookahead;
const limiterParams: LimiterParams = DEVICES.limiter.sanitizeParams({ ceiling: -1 });
const group: Group = { type: 'group', uid: newUid(), name: nextGroupName([]), on: true, collapsed: false, devices: [gate] };
let items: Item[] = normalizeChain([gate, group]);
const flat: FlatDevice[] = flattenChain(items);
const active: FlatDevice[] = activeDevices(items);
const checked: { items: Item[]; problems: string[] } = sanitizeChain(JSON.parse('[]') as unknown, { maxDevices: 16 });
const latencySamples: number = chainLatency(items, 48000);
const cacheKey: string = `${FX_DSP_VERSION}:${chainSignature(items)}`;
for (const it of items) if (isGroup(it)) it.devices.forEach((d: Device) => d.uid);

// ---- registry ------------------------------------------------------------------

const types: DeviceType[] = deviceTypes();
const menu: string[] = types.map((t) => getDevice(t)?.name ?? t);
const desc: DeviceDescriptor<ParamsOf['limiter']> = DEVICES.limiter;
const dsp: Dsp<LimiterParams> = desc.createDsp(48000, limiterParams);
const l = new Float32Array(128);
const r = new Float32Array(128);
const events: number = dsp.process(l, r, l, r, 128);
dsp.setParams({ release: 50 });
dsp.reset();
const sound: object = desc.soundParams(limiterParams);

// ---- edits -------------------------------------------------------------------------

const added = addDevice(items, 'eq8');
if (added) items = added.items;
items = setDeviceParams(items, gate.uid, { threshold: -40 });
items = setItemOn(items, group.uid, false);
items = setItemCollapsed(items, gate.uid, true);
items = renameGroup(items, group.uid, 'Bus');
items = removeItems(items, [gate.uid]);
const audible: boolean = effectiveOn(items, gate.uid);
const diff: { order: boolean; layout: boolean; on: string[]; params: string[]; view: string[] } = diffChains(items, items);
const moved: Item[] | null = moveItems(items, [gate.uid], { groupUid: null, index: 0 });
const grouped = groupItems(items, [gate.uid], (devices) => ({ type: 'group', uid: newUid(), name: 'Group 2', on: true, collapsed: false, devices }));
const ungrouped: Item[] | null = ungroupItems(items, [group.uid]);
const removed: Item[] = removeItem(items, gate.uid);
const sig: string = signature(items);
const located = walk(items).map((w) => [w.item.uid, w.group?.uid ?? null, w.index] as const);
const resolved: Item[] = resolveSelection(items, new Set([gate.uid]));

// ---- gain ------------------------------------------------------------------------

const g: number = faderToGain(0.5) * dbToGain(-6) * dbToGain(null);
const label: string = formatGainDb(g) + gainToDb(g).toFixed(1) + gainToFader(g) + FADER_TAU;

// ---- offline -----------------------------------------------------------------------

const runner: ChainRunner = createChainRunner(items, 48000);
runner.process(l, null, l, r, 128);
runner.flush(l, r);
runner.reset();
const skipped: string[] = runner.skipped.map((s) => `${s.type}: ${s.reason}`);
const strips: OfflineStrip[] = [new OfflineStrip(items, 48000, { gain: 0.5 }), new OfflineStrip([], 48000, { muted: true })];
const lmax: number = alignStrips(strips);
strips[0].gain = 0.25;
strips[0].process(l, r, l, r, 128, { l, r });
const tail: number = strips[1].flush(l, r) + strips[1].delay + strips[1].pad + strips[1].latency + runner.latencyExact;
const alignGroup = new StripGroup({ onLatency: (n: number) => n });
const alignable: Alignable = strips[0];
alignGroup.add(alignable);
alignGroup.remove(alignable);
const groupLatency: number = alignGroup.align() + alignGroup.latency + alignGroup.strips.length;

// ---- loudness ------------------------------------------------------------------------

const meter = new LoudnessMeter(48000, 2, { truePeak: true });
meter.push(l, r, 128);
meter.gap();
meter.push(l, null);
const live: number | null = meter.momentary ?? meter.shortTerm;
const snap: LoudnessResult = meter.result();
const done: LoudnessResult = meter.finish();
meter.reset();
const integrated: number | null = done.integrated ?? snap.level;
const once: LoudnessResult = measureLoudness([l, r], 48000, { truePeak: true });
const tp: number | null = truePeak([l], 48000);
const stats: { samplePeak: number | null; dcOffset: number; clipped: number } = signalStats([l, r]);
const offsets: (number | null)[] = matchGains([once.integrated, integrated, null]);
const k: { shelf: Biquad; highpass: Biquad } = kWeighting(44100);
const gates: number = ABSOLUTE_GATE + RELATIVE_GATE;

// ---- logging -----------------------------------------------------------------------------

const sink: FxLogSink = (level, context, message, data, error) => void [level, context, message, data, error];
setLogger(sink);
setLogger(null);
const log: FxLogger = logger('host');
log.warn('message', { detail: 1 });

// ---- the page: chain, strip, rack ----------------------------------------------------------

async function page(host: HTMLElement): Promise<void> {
  const ctx = new AudioContext();
  const mod: DeviceModule | null = await loadModule('limiter');
  const loaders: (() => Promise<{ default: DeviceModule }>)[] = Object.values(DEVICE_TYPES);
  if (mod) {
    await loadProcessor(ctx, mod.processorUrl);
    const node: AudioWorkletNode = await createFxNode(ctx, mod, mod.defaultParams());
    node.disconnect();
    const frame = deviceFrame(mod, { on: true, onToggle: (on) => on, onRemove: () => undefined });
    frame.setError('This effect could not be started; the sound passes through unchanged.');
    frame.setOn(false);
    host.append(frame.el, frame.body);
  }
  const chain = new Chain(ctx, { meters: false, onMeter: (uid, msg) => [uid, msg], onDeviceError: (uid, message) => [uid, message] });
  await chain.sync(flat);
  chain.setMeters(['a', 'b']);
  chain.setMeters(true);
  const chainLat: number = chain.latency(flat);
  chain.destroy();

  let rack: Rack | null = null;
  const opts: StripOptions = {
    gain: faderToGain(0.8),
    label: 'Channel 2',
    onDeviceMeter: (uid, m) => rack?.onMeter(uid, m),
    onDeviceError: (uid, message) => rack?.setDeviceError(uid, message),
    onLatency: (n) => n,
  };
  const strip = new Strip(ctx, opts);
  const group2 = new WebStripGroup();
  group2.add(strip);
  webAlign([strip]);
  strip.output.connect(ctx.destination);
  strip.preFader.connect(ctx.destination);
  strip.fader.value = 1;
  strip.setGain(0.5, { ramp: FADER_TAU });
  strip.setMuted(false);
  strip.setPad(0);
  await strip.setDevices(items);
  await strip.ready();
  await strip.setMeter((level: StripLevel) => level.peak[0] + level.rms[1] + level.clipped + (level.momentary ?? 0), { point: 'pre', rate: 30, loudness: true });
  const info: number = strip.latency + strip.delay + strip.pad + strip.gain + Number(strip.muted) + strip.devices.length + chainLat;

  const rackOpts: RackOptions = {
    items,
    title: 'Channel 2 FX',
    sampleRate: ctx.sampleRate,
    types: ['eq8', 'limiter'],
    onChange: (next: Item[], change: RackChange) => {
      items = next;
      void strip.setDevices(next);
      return [change.kind, change.label, change.coalesce, change.uids.length];
    },
    onMeterTargets: (uids) => strip.setDeviceMeters(uids),
    disabled: false,
  };
  rack = new Rack(host, rackOpts);
  rack.setItems(rack.items);
  rack.setTitle('Master FX');
  rack.setEmptyText('Nothing here yet.');
  rack.setSampleRate(44100);
  rack.setDisabled(false);
  rack.setVisible(true);
  rack.focus();
  rack.head.append(rack.el.ownerDocument.createElement('span'));
  const count: number = rackCount() + info;
  rack.destroy();
  group2.remove(strip);
  strip.destroy();
  void [loaders, count];
}

export const used = [
  lookahead,
  checked,
  latencySamples,
  cacheKey,
  menu,
  events,
  sound,
  audible,
  diff,
  moved,
  grouped,
  ungrouped,
  removed,
  sig,
  located,
  resolved,
  label,
  skipped,
  lmax,
  tail,
  groupLatency,
  live,
  offsets,
  tp,
  stats,
  k,
  gates,
  page,
];
