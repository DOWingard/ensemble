// The mix format: what a stored mix must look like, what a project without one plays, how channels
// are named, and the gain laws the page draws with.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  DEFAULT_DUCK,
  FADE_MAX,
  MIX_LIMITS,
  channelGain,
  channelName,
  channelTag,
  clampChannel,
  clampDuck,
  clampVideoFade,
  clipsOfSample,
  defaultMix,
  duckToFader,
  fadeFactor,
  faderToDuck,
  faderToVolume,
  findClip,
  fmtDb,
  fmtDuckDepth,
  isAudioMix,
  mixOf,
  mixProblem,
  newChannel,
  nextChannelId,
  snapTime,
  storedMixProblem,
  toFrames,
  videoFadeBlack,
  volumeToFader,
  type AudioMix,
} from '../shared/audioMix';
import {AUDIO_LIMITS, cleanAudioName, folderChain, folderPathProblem, freeName, nameKey, parentFolder, sampleNameOf, samplePath} from '../shared/projectAudio';

/** A mix with a voiceover effect, a bed on a2 and an anchored effect on a3. */
const example = (): AudioMix => ({
  format: 2,
  v1: {fadeIn: 0, fadeOut: 1.5},
  channels: [
    {
      id: 'a1',
      mute: false,
      gain: 1,
      fadeIn: 0,
      fadeOut: 0,
      fx: {devices: [{uid: 'fxm3k2a0', type: 'gate', on: true, collapsed: false, params: {threshold: -50, return: 3, attack: 0.1, hold: 20, release: 100, floor: -80, flip: false, lookahead: 0, scHpf: 0}}]},
      clips: [],
    },
    {id: 'a2', mute: false, gain: 0.25, fadeIn: 2, fadeOut: 3, fx: {devices: []}, clips: [{id: 'k3f9a1c0b77', sample: 's0a1b2c3d4e5f', start: 0, in: 0, out: 183.4, gain: 1, fadeIn: 0, fadeOut: 0}]},
    {
      id: 'a3',
      mute: false,
      gain: 1,
      fadeIn: 0,
      fadeOut: 0,
      fx: {devices: []},
      clips: [{id: 'k77de01a2b3', sample: 's9f8e7d6c5b4a', start: 31.2, in: 0, out: 2.4, gain: 0.8, fadeIn: 0, fadeOut: 0.25, anchor: {beat: 4, offset: 1.35}}],
    },
  ],
  nextChannel: 4,
  master: {fx: {devices: []}},
  duck: {amount: 0.75, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential', spectral: false},
});

const changed = (fn: (m: any) => void): unknown => {
  const m = structuredClone(example());
  fn(m);
  return m;
};

test('a project that never changed its mix plays the voiceover alone, with no effects', () => {
  const mix = defaultMix();
  assert.deepEqual(mix, {
    format: 2,
    v1: {fadeIn: 0, fadeOut: 0},
    channels: [{id: 'a1', mute: false, gain: 1, fadeIn: 0, fadeOut: 0, fx: {devices: []}, clips: []}],
    nextChannel: 2,
    master: {fx: {devices: []}},
    duck: DEFAULT_DUCK,
  });
  // The master chain starts empty: the output limiter is not a device of it.
  assert.deepEqual(mix.master.fx.devices, []);
  assert.equal(isAudioMix(mix), true);
  assert.notEqual(defaultMix().channels, defaultMix().channels, 'every default is its own object');
  assert.deepEqual(mixOf({}), mix);
});

test('a stored mix is used when it has the format, and left alone when it has not', () => {
  const mix = example();
  assert.equal(mixProblem(mix), null);
  assert.equal(mixOf({audioMix: mix}), mix);
  assert.equal(storedMixProblem({audioMix: mix}), null);
  assert.equal(storedMixProblem({}), null);

  // The earlier shape of a mix is not this format: the project plays with the defaults.
  const old = {v1: {fadeIn: 0, fadeOut: 0}, a1: {volume: 1, fadeIn: 0, fadeOut: 0}, a2: {volume: 1, fadeIn: 0, fadeOut: 0, items: []}, duck: DEFAULT_DUCK};
  assert.equal(isAudioMix(old), false);
  assert.deepEqual(mixOf({audioMix: old}), defaultMix());
  assert.match(storedMixProblem({audioMix: old}) ?? '', /format 2/);
});

test('what makes a mix unusable', () => {
  const cases: [string, unknown, RegExp][] = [
    ['not an object', [], /not an object/],
    ['no channels', changed((m) => (m.channels = [])), /no channels/],
    ['voiceover not first', changed((m) => m.channels.reverse()), /first channel/],
    ['no voiceover', changed((m) => m.channels.shift()), /first channel/],
    ['two voiceovers', changed((m) => (m.channels[1].id = 'a1')), /first channel/],
    ['clips on the voiceover', changed((m) => m.channels[0].clips.push(m.channels[1].clips[0])), /voiceover channel cannot hold clips/],
    ['a channel id twice', changed((m) => (m.channels[2].id = 'a2')), /two channels/],
    ['a clip id twice', changed((m) => (m.channels[2].clips[0].id = m.channels[1].clips[0].id)), /two clips/],
    ['a malformed channel id', changed((m) => (m.channels[1].id = 'b2')), /valid id/],
    ['a malformed clip id', changed((m) => (m.channels[1].clips[0].id = 'c-19')), /valid id/],
    ['a path as a sample', changed((m) => (m.channels[1].clips[0].sample = 'audio/sfx/door.wav')), /sample id/],
    ['a gain above the fader', changed((m) => (m.channels[1].gain = 1.5)), /out of range/],
    ['a clip gain above +12 dB', changed((m) => (m.channels[1].clips[0].gain = MIX_LIMITS.clipGain + 0.1)), /gain/],
    ['out before in', changed((m) => (m.channels[1].clips[0].out = 0)), /in < out/],
    ['a negative start', changed((m) => (m.channels[1].clips[0].start = -1)), /start/],
    ['fades longer than the clip', changed((m) => (m.channels[2].clips[0].fadeIn = 2.3)), /fades/],
    ['a NaN', changed((m) => (m.channels[1].fadeIn = NaN)), /out of range/],
    ['an anchor without a beat', changed((m) => (m.channels[2].clips[0].anchor = {offset: 1})), /anchor/],
    ['no chain', changed((m) => delete m.channels[1].fx), /fx/],
    ['a device without a uid', changed((m) => (m.master.fx.devices = [{type: 'gate'}])), /uid/],
    ['no master', changed((m) => delete m.master), /master/],
    ['a counter behind the channels', changed((m) => (m.nextChannel = 3)), /nextChannel/],
    ['no counter', changed((m) => delete m.nextChannel), /nextChannel/],
    ['no ducking', changed((m) => delete m.duck), /duck/],
    ['an unknown curve', changed((m) => (m.duck.curve = 'cubic')), /curve/],
    ['a picture fade out of range', changed((m) => (m.v1.fadeOut = FADE_MAX + 1)), /v1/],
  ];
  for (const [name, mix, why] of cases) {
    assert.equal(isAudioMix(mix), false, name);
    assert.match(mixProblem(mix) ?? '', why, name);
  }
});

test('channels: the name is fixed, the tag is the position, an id is never given twice', () => {
  const mix = example();
  assert.equal(channelName('a1'), 'Voiceover');
  assert.equal(channelName('a2'), 'Background');
  assert.equal(channelName('a17'), 'Background');
  assert.deepEqual(['a1', 'a2', 'a3', 'a9'].map((id) => channelTag(mix, id)), ['A1', 'A2', 'A3', '']);

  // After a2 is deleted, a3 is shown as A2 and keeps its id.
  const without = {...mix, channels: mix.channels.filter((c) => c.id !== 'a2')};
  assert.equal(channelTag(without, 'a3'), 'A2');
  // The next channel is a4, not a2 again: what pointed at the deleted a2 cannot hit a new channel.
  assert.deepEqual(nextChannelId(without), {id: 'a4', nextChannel: 5});
  assert.deepEqual(nextChannelId(defaultMix()), {id: 'a2', nextChannel: 3});
  // A counter that fell behind the channels is not trusted.
  assert.deepEqual(nextChannelId({...mix, nextChannel: 2}), {id: 'a4', nextChannel: 5});
  // Only when the numbers run out does the smallest free one return.
  assert.deepEqual(nextChannelId({...without, nextChannel: 1000}), {id: 'a2', nextChannel: 1000});

  assert.equal(findClip(mix, 'k77de01a2b3')?.channel.id, 'a3');
  assert.equal(findClip(mix, 'k0000000000'), null);
  assert.deepEqual(clipsOfSample(mix, 's0a1b2c3d4e5f').map((x) => x.clip.id), ['k3f9a1c0b77']);
  assert.deepEqual(newChannel('a5'), {id: 'a5', mute: false, gain: 1, fadeIn: 0, fadeOut: 0, fx: {devices: []}, clips: []});
});

test('times live on the 48 kHz sample grid', () => {
  assert.equal(toFrames(1), 48000);
  assert.equal(toFrames(0.1 + 0.2), 14400);
  assert.equal(snapTime(0.1 + 0.2), 14400 / 48000);
  assert.equal(snapTime(1 / 48000 + 1e-7), 1 / 48000);
  assert.equal(toFrames(snapTime(123.456789)), toFrames(123.456789));
});

test('clamps put every control in its range', () => {
  assert.deepEqual(clampChannel({gain: 3, fadeIn: -1, fadeOut: 99, mute: true}), {gain: 1, fadeIn: 0, fadeOut: FADE_MAX, mute: true});
  assert.deepEqual(clampVideoFade({fadeIn: -2, fadeOut: 7}), {fadeIn: 0, fadeOut: FADE_MAX});
  assert.deepEqual(clampDuck({amount: 2, threshold: -200, attack: 9, hold: -1, release: 9, curve: 'cubic' as 'linear', spectral: 1 as unknown as boolean}), {
    amount: 1,
    threshold: -70,
    attack: 0.5,
    hold: 0,
    release: 5,
    curve: 'exponential',
    spectral: true,
  });
});

test('fade factor, channel gain and the black over the picture', () => {
  const f = {fadeIn: 2, fadeOut: 4};
  assert.equal(fadeFactor(f, -0.1, 10), 0);
  assert.equal(fadeFactor(f, 0, 10), 0);
  assert.equal(fadeFactor(f, 1, 10), 0.5);
  assert.equal(fadeFactor(f, 5, 10), 1);
  assert.equal(fadeFactor(f, 8, 10), 0.5);
  assert.equal(fadeFactor(f, 10, 10), 0);
  assert.equal(fadeFactor({fadeIn: 0, fadeOut: 0}, 3, 10), 1);
  // Overlapping fades multiply.
  assert.equal(fadeFactor({fadeIn: 4, fadeOut: 4}, 1, 2), 0.25 * 0.25);

  const ch = {mute: false, gain: 0.5, fadeIn: 2, fadeOut: 0};
  assert.equal(channelGain(ch, 1, 10), 0.25);
  assert.equal(channelGain(ch, 5, 10), 0.5);
  assert.equal(channelGain({...ch, mute: true}, 5, 10), 0);
  assert.equal(channelGain({...ch, gain: 0}, 5, 10), 0);
  assert.equal(channelGain(ch, 10, 10), 0);

  assert.equal(videoFadeBlack({fadeIn: 0, fadeOut: 0}, 5, 10), 0);
  assert.equal(videoFadeBlack(f, 0, 10), 1);
  assert.equal(videoFadeBlack(f, 1, 10), 0.5);
  assert.equal(videoFadeBlack(f, 5, 10), 0);
  assert.ok(videoFadeBlack(f, 10, 10) > 0.999);
});

test('tapers and the texts made from them', () => {
  assert.equal(faderToVolume(0.5), 0.25);
  assert.equal(volumeToFader(0.25), 0.5);
  assert.equal(faderToVolume(2), 1);
  assert.equal(fmtDb(0), '−∞ dB');
  assert.equal(fmtDb(1), '0.0 dB');
  assert.equal(fmtDb(0.5), '−6.0 dB');
  assert.equal(fmtDb(4), '+12.0 dB');
  assert.equal(faderToDuck(0.5), 0.75);
  assert.equal(duckToFader(0.75), 0.5);
  assert.equal(fmtDuckDepth(0), 'Off');
  assert.equal(fmtDuckDepth(0.75), '12.0 dB');
  assert.equal(fmtDuckDepth(1), '∞ dB');
});

test('sample and folder names are safe file names', () => {
  assert.equal(cleanAudioName('  door   thud ', 'sample'), 'door thud');
  assert.equal(cleanAudioName('a/b\\c:d*e?f"g<h>i|j', 'sample'), 'a b c d e f g h i j');
  assert.equal(cleanAudioName('..hidden', 'sample'), 'hidden');
  assert.equal(cleanAudioName('\u0007\u0000', 'sample'), 'audio');
  assert.equal(cleanAudioName(' . ', 'folder'), 'folder');
  assert.equal(cleanAudioName('e\u0301', 'sample'), '\u00e9');
  assert.equal([...cleanAudioName('x'.repeat(500), 'sample')].length, AUDIO_LIMITS.sampleName);
  assert.equal([...cleanAudioName('x'.repeat(500), 'folder')].length, AUDIO_LIMITS.folderName);
  // A name of wide characters still fits a file name with a suffix and an extension.
  assert.ok(Buffer.byteLength(cleanAudioName('\u{1F3B5}'.repeat(120), 'sample')) <= 200);

  assert.equal(sampleNameOf('Door Thud.final.WAV'), 'Door Thud.final');
  assert.equal(sampleNameOf('C:\\sounds\\whoosh.mp3'), 'whoosh');
  assert.equal(sampleNameOf('.wav'), 'wav');

  assert.equal(samplePath('', 'whoosh'), 'audio/whoosh.wav');
  assert.equal(samplePath('sfx/doors', 'thud'), 'audio/sfx/doors/thud.wav');
  assert.equal(nameKey('Whoosh'), nameKey('WHOOSH'));
  assert.equal(freeName('whoosh', new Set()), 'whoosh');
  assert.equal(freeName('Whoosh', new Set(['whoosh', 'whoosh 2'])), 'Whoosh 3');
  assert.deepEqual(folderChain('a/b/c'), ['a', 'a/b', 'a/b/c']);
  assert.deepEqual(folderChain(''), []);
  assert.equal(parentFolder('a/b/c'), 'a/b');
  assert.equal(parentFolder('a'), '');
});

test('a folder path names real directories, so it is never repaired', () => {
  for (const ok of ['', 'sfx', 'music/beds', 'a/b/c/d/e/f', 'Été 2']) assert.equal(folderPathProblem(ok), null, ok);
  for (const bad of ['..', 'a/../b', './a', 'a//b', '/a', 'a/', ' a', 'a:b', '.git', 'a/b/c/d/e/f/g', 'x'.repeat(81)]) assert.notEqual(folderPathProblem(bad), null, bad);
  assert.notEqual(folderPathProblem(7), null);
  assert.notEqual(folderPathProblem(undefined), null);
});
