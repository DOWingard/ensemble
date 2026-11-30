# fx

Audio effects for a mixer: five devices (EQ 8, Gate, Glue Comp, Saturator, Limiter), a live effects chain on AudioWorklets, a channel strip with fader and latency pad, an effects rack editor for the page, an offline chain runner for Node, and BS.1770 loudness measurement. The same device code runs in the browser's audio thread and in Node, so an offline render equals what a page plays, to float rounding.

## Requirements

- Node.js 22 or newer for the Node parts and the tests.
- A browser with AudioWorklet for the page parts (`Chain`, `Strip`, `Rack`).
- `fx.css` uses the `--en-*` design tokens of `@ensemble/theme`; load the theme's stylesheet on any page that shows a rack.

## Run

```sh
npm test             # Node tests: devices, limiter, worklet = offline, model, offline runner, alignment, gain, loudness, meter, rack edits, exports
npm run typecheck    # the declaration files and a strict TypeScript program that uses every entry
```

## Entries

| Import | Contents | Runs in |
|---|---|---|
| `@ensemble/fx` | device registry, chain model and edits, alignment, gain helpers, offline runner, loudness, logger hook | Node, page, worklet |
| `@ensemble/fx/web` | `Chain`, `DEVICE_TYPES`, `loadModule`, `loadProcessor`, `createFxNode`, `deviceFrame`, `Strip`, `StripGroup`, `alignStrips` | page (imports cleanly in Node) |
| `@ensemble/fx/rack` | `Rack`, `rackCount` | page (imports cleanly in Node) |
| `@ensemble/fx/fx.css` | controls, devices, rack, context menu | page |

Every module imports with relative paths only and touches neither the DOM nor Web Audio when it is imported, so the source folder can be served as plain ES modules (map a URL such as `/fx/` to `src/`) or bundled. Worklet processors are loaded with `new URL('./processor.js', import.meta.url)`; a bundler must serve this package as source, not pre-bundled. Types are hand-written `.d.ts` files next to each entry.

## The chain

A chain is plain JSON that the host stores in its own project: a list of devices and groups (one level, a group never holds a group).

```json
[
  {"uid": "fxm3k2a0", "type": "gate", "on": true, "collapsed": false,
   "params": {"threshold": -50, "return": 3, "attack": 0.1, "hold": 20, "release": 100, "floor": -80, "flip": false, "lookahead": 5, "scHpf": 0}},
  {"type": "group", "uid": "fxm3k2a1", "name": "Group 1", "on": true, "collapsed": false, "devices": [
    {"uid": "fxm3k2a2", "type": "limiter", "on": true, "collapsed": true,
     "params": {"gain": 0, "ceiling": -1, "release": 100, "lookahead": 5}}]}
]
```

- A device is audible when it is on and its group is on. Only the flat list (`flattenChain`) reaches audio.
- `collapsed` and group names are display data, saved with the chain.
- `normalizeChain(items)` loads a saved chain: fills in params a device gained since, drops unknown types and empty groups, replaces repeated uids. Values are kept as saved, so loading never changes a sound.
- `sanitizeChain(items, {maxDevices = 32})` is the strict form for untrusted input. It returns `{items, problems}`: params clamped and snapped, uids that are not `[A-Za-z0-9_-]{1,40}` replaced, group names cut to 40 characters, a nested group dissolved into its parent, devices past `maxDevices` dropped, one line in `problems` per repair. It is idempotent. Uids are made unique within one chain; uniqueness across several chains is the host's job.
- `chainLatency(items, sampleRate)` is the exact (fractional) latency of the audible devices; `chainSignature(items)` is equal for two chains exactly when they sound the same (uids, folding, names, switched-off devices and display-only params do not count), for cache keys. It includes `FX_DSP_VERSION`, which changes whenever a device's output changes.

## Devices

| Type | Name | Latency (samples) | Meter message fields |
|---|---|---|---|
| `eq8` | EQ 8 | 0 | `spectrum`, `fMin`, `bandsPerOct`, `peak` |
| `gate` | Gate | `round(lookahead ms · fs / 1000)` (0, 1 or 5 ms) | `inPeak`, `outPeak`, `env`, `gain`, `open` |
| `glue` | Glue Comp | 0 | `gr`, `grMax`, `inPeak`, `outPeak`, `scPeak` |
| `saturator` | Saturator | 1/6 | `inPeak`, `outPeak`, `inRange`, `trace` |
| `limiter` | Limiter | `round(lookahead ms · fs / 1000)` (1 or 5 ms) | `inPeak`, `outPeak`, `gr` (dB) |

`DEVICES[type]` (or `getDevice(type)`, which returns `null` for anything else, `'constructor'` included) is the descriptor: `name`, `defaultParams()`, `sanitizeParams(p)`, `latency(p, sampleRate)`, `soundParams(p)` and `createDsp(sampleRate, params)`. A DSP has `process(inL, inR, outL, outR, n)`, which returns the number of non-finite samples it replaced (0 normally), `reset()` and `setParams(p)`. `outL` may be `inL`, `outR` may be `inR`, `inR` may be `inL`; `outL` and `outR` must differ.

The **Limiter** is a look-ahead peak limiter: the gain needed to keep each sample under the ceiling is taken as the minimum over the look-ahead window, released exponentially, and smoothed by a moving average over the same window, so the gain is already down when a peak arrives. The output never passes the ceiling, and below the ceiling the signal passes bit for bit, only delayed by the look-ahead.

## Using it in a page

```js
import { Strip, StripGroup } from '@ensemble/fx/web';
import { Rack } from '@ensemble/fx/rack';

const group = new StripGroup();
const strip = new Strip(ctx, { gain, label: 'Channel 2',
  onDeviceMeter: (uid, m) => rack.onMeter(uid, m),
  onDeviceError: (uid, message) => rack.setDeviceError(uid, message) });
group.add(strip);
strip.output.connect(bus);
await strip.setDevices(items);
const rack = new Rack(element, { title: 'Channel 2 FX', items, sampleRate: ctx.sampleRate,
  onChange: (next, change) => { save(next, change); strip.setDevices(next); },
  onMeterTargets: (uids) => strip.setDeviceMeters(uids) });
// a change from elsewhere (undo, discard): rack.setItems(items); strip.setDevices(items);
// channel removed:                         rack.destroy(); group.remove(strip); strip.destroy();
```

- **Strip**: `input → chain → pad → preFader → fader → mute → output`. `fader` is the linear gain `AudioParam` (0 is silence; values above 1 are allowed). `setGain(g, {ramp})` moves it with a time constant (`FADER_TAU`, 20 ms, by default) and lands on exactly 0 after ten time constants when `g` is 0. `setDevices(items)` touches only what changed (a new order rebuilds the wiring; otherwise power and params go to the existing nodes) and never rejects. `setMeter(listener, {point: 'post' | 'pre', rate, loudness})` reports `{peak, rms, clipped, momentary}` `rate` times a second.
- **Alignment**: each strip's `latency` is the rounded latency of its chain. A `StripGroup` pads every member to the slowest: `pad_i = max_j L_j − L_i`. The pad sits before the fader, so `preFader` is aligned too. When the slowest member changes, every other member's pad changes with it.
- **Rack**: one per chain, any number per page, built with classes only (no element ids). Click to select (Ctrl/Shift-click for several), drag title bars to reorder or to move devices into and out of groups, double-click a title bar to fold it, double-click a group's name to rename it, right-click for Group / Ungroup / Remove, Ctrl+G and Ctrl+Shift+G in the rack clicked last. Every edit calls `onChange(items, change)` with the new immutable list and `{kind, uids, label, coalesce}`; `label` is ready for an undo list, and parameter edits of one pointer gesture share a `coalesce` key. `setItems` redraws only what changed. A device whose controls fail to load shows a frame with a message; its audio still runs.
- **Gain helpers**: `dbToGain`, `gainToDb`, `faderToGain(p) = p²` and `gainToFader` (half way is −12 dB), `formatGainDb(g)` (`'−6.0 dB'`, `'−∞ dB'`, with a typographic minus).

## Offline (Node or page)

```js
import { OfflineStrip, alignStrips } from '@ensemble/fx';

const strips = channels.map((c) => new OfflineStrip(c.devices, 48000, { gain: c.gain }));
const lmax = alignStrips(strips);
const master = new OfflineStrip(masterDevices, 48000);
const skip = lmax + master.delay;   // drop this many frames at the start of the master output,
                                    // and feed this many zero frames after the last input block
```

`createChainRunner(items, sampleRate)` runs the audible devices in order over Float32 blocks with `process(inL, inR, outL, outR, n)` (`inR` may be `null` for a mono source), `flush(outL, outR, n = latency)` for the tail, and `reset()`. Unknown types are skipped and listed in `skipped`. `OfflineStrip` adds the integer pad, an optional pre-fader copy and the gain (or mute). Neither allocates while processing.

Why the two paths agree: every processor calls the descriptor's `createDsp` and then only `dsp.process`, exactly what the runner calls; an unconnected processor input is processed as a block of zeros (never a reset), exactly as the runner is fed zeros. The tests drive the processors under a fake worklet and compare them with the runner to 1e-6.

## Loudness

`measureLoudness(channels, sampleRate, {truePeak})` and the streaming `LoudnessMeter(sampleRate, channels)` implement ITU-R BS.1770: K-weighting designed for any rate from 8 kHz to 768 kHz, 400 ms blocks with 75 % overlap, an absolute gate at −70 LUFS and a relative gate 10 LU below the ungated level. Results are JSON-safe: silence is `null`, never `-Infinity`; `integrated` is `null` when no block passes the gates (always under 400 ms, where `level` falls back to the loudest momentary window). `momentary` (400 ms) and `shortTerm` (3 s) are available while streaming. The true peak is estimated by interpolating between samples with a 12-tap Kaiser-windowed sinc (4× below 96 kHz, 2× below 192 kHz, the samples themselves above).

To measure only where a signal exists, push each region (clip) and call `meter.gap()` between regions. Do not push silence between them: zero-padding pulls the edge blocks down and reads a 0.5 s clip about 2 dB too quiet. Long digital silence inside one region is harmless (the absolute gate drops it).

`matchGains(levels)` gives each level its offset to the quietest one (`null` stays `null`); `signalStats(channels)` gives the sample peak, the DC offset and the number of clipped samples.

## Logging

Failures are logged as one JSON line each (`timestamp`, `level`, `context`, `message`, data, `error`, `stack`) on the console. A host routes them into its own log with `setLogger((level, context, message, data, error) => …)`; `setLogger(null)` restores the default. Contexts: `fx.chain`, `fx.strip`, `fx.rack`, `fx.ui`, `fx.model`, `fx.offline`, `fx.loudness`, `fx.selftest` and `fx.device.<type>` (messages from the processors, at most one per second each).

## Development page and self-test

`src/harness.html?fx=<type>&src=<vocal|pink|drums|sine|sweep>&autoplay=1` mounts one device with a test signal. Its *Run self-test* button runs `selfTest()` from `src/selftest.js`, which a host can also call (`import('/fx/selftest.js').then((m) => m.selfTest())`): on an offline audio context it checks that every device module loads, that a five-device chain in real AudioWorklets equals the offline runner, that two strips in a group stay sample aligned, that a fader at 0 is silent, and that two racks mount without ids and release their listeners.

## Adding a device

Add a folder `src/<type>/` with `dsp.js` (the DSP class and `export const device`, the descriptor), `processor.js` (`deviceProcessor(device, {meterFields})` from `worklet-kit.js`, registered as `fx-<type>`) and `index.js` (the controls: `mountUI(body, {params, setParams, sampleRate})`), its CSS in `fx.css`, and one line in each of `DEVICES` (`devices.js`), `DEVICE_TYPES` and the processor map (`chain.js`). The device tests then cover it automatically.
